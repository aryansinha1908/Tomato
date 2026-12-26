import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { redis } from '../../src/infra/redis.js';
import { reportProblem } from '../../src/modules/ops/problems.js';
import { savePing } from '../../src/modules/locations/location.store.js';
import { type Actor, eventTypes, makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const get = async (who: Actor, path: string) => (await call('GET', path, { token: who.token })).body;
const post = (who: Actor, path: string, body?: object) => call('POST', path, { token: who.token, body });

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

it('only admins get in', async () => {
  const [customer, rider] = [await makeUser('customer'), await makeUser('rider')];
  for (const who of [customer, rider]) {
    for (const path of ['/api/ops/problems', '/api/ops/users', `/api/ops/orders/${customer.id}/history`]) {
      expect((await call('GET', path, { token: who.token })).status).toBe(403);
    }
    expect((await post(who, `/api/ops/users/${rider.id}/status`, { status: 'active' })).status).toBe(403);
    expect((await post(who, `/api/ops/orders/${rider.id}/refund`, { refund_id: 'r', amount: 1 })).status).toBe(403);
  }
});

describe('the list of problems', () => {
  it('shows open ones, newest first, in pages, until someone resolves them', async () => {
    const admin = await makeUser('admin');
    for (const n of [1, 2, 3]) await reportProblem('PAYMENT_FAILED', { subject: `evt_${n}` });
    await reportProblem('PAYMENT_FAILED', { subject: 'evt_1' }); // again: still one
    const first = await get(admin, '/api/ops/problems?kind=PAYMENT_FAILED&limit=2');
    expect(first.problems.map((p: { subject: string }) => p.subject)).toEqual(['evt_3', 'evt_2']);
    const second = await get(admin, `/api/ops/problems?kind=PAYMENT_FAILED&limit=2&before=${first.next}`);
    expect(second).toMatchObject({ problems: [{ subject: 'evt_1' }], next: null });

    const { id } = second.problems[0];
    expect((await post(admin, `/api/ops/problems/${id}/resolve`, { note: 'Called them' })).body).toMatchObject({ resolved_by: admin.id, note: 'Called them' });
    expect((await get(admin, '/api/ops/problems?kind=PAYMENT_FAILED')).problems).toHaveLength(2);
    expect((await get(admin, '/api/ops/problems?kind=PAYMENT_FAILED&open=false')).problems).toHaveLength(1);
    expect((await post(admin, '/api/ops/problems/999999/resolve')).status).toBe(404);
  });

  it('a customer can report an order, also after it was delivered, and again', async () => {
    const order = await makeOrder('DELIVERED');
    const report = (who: Actor, message: string) => post(who, `/api/orders/${order.id}/report`, { message });
    expect((await report(order.customer, 'It never arrived')).status).toBe(202);
    expect((await report(await makeUser('customer'), 'Mine now')).status).toBe(403);
    expect((await report(order.customer, ' ')).status).toBe(400);
    const { problems } = await get(order.admin, '/api/ops/problems?kind=CUSTOMER_REPORT');
    expect(problems).toMatchObject([{ order_id: order.id, data: { message: 'It never arrived' } }]);
    await post(order.admin, `/api/ops/problems/${problems[0].id}/resolve`);
    await report(order.customer, 'Still nothing');
    expect((await get(order.admin, '/api/ops/problems?kind=CUSTOMER_REPORT')).problems).toMatchObject([{ data: { message: 'Still nothing' } }]);
  });
});

describe('was the rider really there?', () => {
  const at = (rider: Actor, lat: number, lng: number) => savePing(rider.id, lat, lng, { check: false });
  const move = (order: { id: string; rider: Actor }, status: string) => post(order.rider, `/api/orders/${order.id}/status`, { status });
  const evidence = async (orderId: string) =>
    (await pool.query("SELECT data FROM order_events WHERE order_id = $1 AND type = 'STATUS_CHANGED' ORDER BY id DESC LIMIT 1", [orderId])).rows[0].data;
  const problems = async (orderId: string) => (await pool.query('SELECT subject FROM problems WHERE order_id = $1', [orderId])).rows.map((r) => r.subject);

  it('at the door: written down, and nothing to look at', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await at(order.rider, 12.97, 77.59); // the restaurant
    await move(order, 'PICKED_UP');
    await at(order.rider, 12.9801, 77.6); // 11 m from the customer
    await move(order, 'DELIVERED');
    expect((await evidence(order.id)).rider_distance_m).toBeLessThan(20);
    expect(await problems(order.id)).toEqual([]);
  });

  it('"delivered" from the restaurant, or without a signal: allowed, but someone is told', async () => {
    const [far, silent] = [await makeOrder('PICKED_UP'), await makeOrder('PICKED_UP')];
    await at(far.rider, 12.97, 77.59);
    expect((await move(far, 'DELIVERED')).status).toBe(200);
    expect((await evidence(far.id)).rider_distance_m).toBeGreaterThan(1_500);
    expect(await problems(far.id)).toEqual([`${far.id} DELIVERED ${far.rider.id}`]);
    expect((await move(silent, 'DELIVERED')).status).toBe(200);
    expect((await evidence(silent.id)).rider_distance_m).toBeNull();
    expect(await problems(silent.id)).toEqual([`${silent.id} DELIVERED ${silent.rider.id}`]);
  });

  it('when Redis is down we know nothing, so nobody is accused', async () => {
    const order = await makeOrder('PICKED_UP');
    vi.spyOn(redis, 'hmget').mockRejectedValue(new Error('down'));
    expect((await move(order, 'DELIVERED')).status).toBe(200);
    expect(await evidence(order.id)).not.toHaveProperty('rider_distance_m');
    expect(await problems(order.id)).toEqual([]);
  });
});

describe('refunds', () => {
  /** Cancelled after one payment of 240. */
  async function paidAndCancelled() {
    const order = await makeOrder('CANCELLED');
    return { ...order, refund: (refund_id: string, amount: number) => post(order.admin, `/api/ops/orders/${order.id}/refund`, { refund_id, amount }) };
  }

  it('can be found, made in parts, and are then finished', async () => {
    const { id, admin, refund } = await paidAndCancelled();
    expect((await get(admin, '/api/orders?refund_due=true')).orders.map((o: { id: string }) => o.id)).toContain(id);
    expect((await refund(`${id}-1`, 100)).body).toMatchObject({ refund_due: true, refund_owed: 140, refunded: 100 });
    expect((await refund(`${id}-2`, 140)).body).toMatchObject({ refund_due: false, refund_owed: 0, refunded: 240 });
    expect((await get(admin, '/api/orders?refund_due=true')).orders.map((o: { id: string }) => o.id)).not.toContain(id);
    expect(await eventTypes(id)).toEqual(['REFUNDED', 'REFUNDED']);
  });

  it('the same refund counts once, also when sent 10 times at once', async () => {
    const { id, refund } = await paidAndCancelled();
    const all = await Promise.all(Array.from({ length: 10 }, () => refund(`${id}-1`, 100)));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(all.at(-1)!.body.refunded).toBe(100);
    expect((await refund(`${id}-1`, 50)).body.error.code).toBe('REFUND_ID_USED');
  });

  it('never more than was paid', async () => {
    const { id, refund } = await paidAndCancelled();
    expect((await refund(`${id}-1`, 241)).body.error.code).toBe('REFUND_TOO_HIGH');
    const both = await Promise.all([refund(`${id}-2`, 200), refund(`${id}-3`, 200)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 422]);
  });

  it('money that went back before the order was cancelled is not owed again', async () => {
    const order = await makeOrder('ACCEPTED');
    const early = { refund_id: `${order.id}-1`, amount: 100 };
    expect((await post(order.admin, `/api/ops/orders/${order.id}/refund`, early)).body.error.code).toBe('REFUND_NOT_OWED');
    expect((await post(order.admin, `/api/ops/orders/${order.id}/refund`, { ...early, goodwill: true })).body).toMatchObject({ refund_owed: 0, refunded: 100 });
    expect((await post(order.admin, `/api/orders/${order.id}/status`, { status: 'CANCELLED' })).body).toMatchObject({ refund_owed: 140, refunded: 100 });
    expect((await post(order.admin, `/api/ops/orders/${order.id}/refund`, { refund_id: `${order.id}-2`, amount: 140 })).body).toMatchObject({ refund_due: false });
  });
});

describe('refunds, after the second review', () => {
  const open = async (admin: Actor, orderId: string) =>
    (await get(admin, '/api/ops/problems?kind=REFUND_DUE&limit=100')).problems.filter((p: { order_id: string }) => p.order_id === orderId);

  it('money we owe is on the list of problems until it is written down', async () => {
    const order = await makeOrder('ACCEPTED');
    await post(order.admin, `/api/orders/${order.id}/status`, { status: 'CANCELLED' });
    expect(await open(order.admin, order.id)).toMatchObject([{ data: { amount: 240 } }]);
    await post(order.admin, `/api/ops/orders/${order.id}/refund`, { refund_id: `${order.id}-1`, amount: 100 });
    expect(await open(order.admin, order.id)).toMatchObject([{ data: { amount: 140 } }]);
    await post(order.admin, `/api/ops/orders/${order.id}/refund`, { refund_id: `${order.id}-2`, amount: 140 });
    expect(await open(order.admin, order.id)).toEqual([]);
  });

  it('one written down for the wrong order can be taken back, and used for the right one', async () => {
    const [wrong, right] = [await makeOrder('CANCELLED'), await makeOrder('CANCELLED')];
    const path = `/api/ops/orders/${wrong.id}/refund`;
    const refund = { refund_id: `re ${wrong.id}/1`, amount: 240 };
    expect((await post(wrong.admin, path, refund)).body.refund_owed).toBe(0);
    const remove = () => call('DELETE', `${path}/${encodeURIComponent(refund.refund_id)}`, { token: wrong.admin.token });
    expect((await remove()).body).toMatchObject({ refund_owed: 240, refunded: 0 });
    expect(await open(wrong.admin, wrong.id)).toHaveLength(1);
    expect((await remove()).body.error.code).toBe('REFUND_NOT_FOUND');
    expect((await post(wrong.admin, `/api/ops/orders/${right.id}/refund`, refund)).body.refund_owed).toBe(0);
    expect(await eventTypes(wrong.id)).toEqual(['REFUNDED', 'REFUND_REMOVED']);
  });
});

describe('who did what', () => {
  it('the history of an account names the admin', async () => {
    const [admin, rider] = [await makeUser('admin'), await makeUser('rider', { status: 'pending' })];
    await post(admin, `/api/ops/users/${rider.id}/status`, { status: 'active' });
    await post(admin, `/api/ops/users/${rider.id}/status`, { status: 'blocked' });
    expect((await get(admin, `/api/ops/users/${rider.id}/history`)).events).toMatchObject([
      { actor_id: admin.id, data: { from: 'active', to: 'blocked' } }, { actor_id: admin.id, data: { from: 'pending', to: 'active' } },
    ]);
  });

  it('the newest part of a long history comes first, and leads to the rest', async () => {
    const { id, admin } = await makeOrder('ACCEPTED');
    await pool.query("INSERT INTO order_events (order_id, type, data) SELECT $1, 'SUPPORT_ANSWERED', jsonb_build_object('n', n) FROM generate_series(1, 520) n", [id]);
    const numbers = (page: { events: { data: { n: number } }[] }) => [page.events[0]!.data.n, page.events.at(-1)!.data.n];
    const newest = await get(admin, `/api/ops/orders/${id}/history`);
    expect(numbers(newest)).toEqual([21, 520]);
    const older = await get(admin, `/api/ops/orders/${id}/history?before=${newest.next}`);
    expect([numbers(older), older.next]).toEqual([[1, 20], null]);
  });

  it('the numbers of the last 24 hours', async () => {
    const order = await makeOrder('DELIVERED');
    await pool.query("UPDATE orders SET accepted_at = now() - interval '40 minutes', ready_at = now() - interval '20 minutes', assigned_at = now() - interval '18 minutes', delivered_at = now(), promised_at = now() - interval '5 minutes' WHERE id = $1", [order.id]);
    const stats = await get(order.admin, '/api/ops/stats');
    expect(stats.placed).toBeGreaterThan(0);
    expect(stats.delivered_late).toBeGreaterThan(0);
    expect(stats.find_rider_seconds.slowest_5_percent).toBeGreaterThan(0);
    expect(stats.delivery_seconds.slowest_5_percent).toBeLessThanOrEqual(2_400);
    expect((await call('GET', '/api/ops/stats', { token: order.customer.token })).status).toBe(403);
  });
});

describe('accounts', () => {
  it('approves a new rider, and blocks one', async () => {
    const [admin, rider] = [await makeUser('admin'), await makeUser('rider', { status: 'pending' })];
    expect((await get(admin, '/api/ops/users?status=pending')).users.map((u: { id: string }) => u.id)).toEqual([rider.id]);
    const set = (status: string, id = rider.id) => post(admin, `/api/ops/users/${id}/status`, { status });
    expect((await set('active')).body).toMatchObject({ id: rider.id, status: 'active' });
    expect((await call('GET', '/api/auth/me', { token: rider.token })).status).toBe(200);
    await set('blocked');
    expect((await call('GET', '/api/auth/me', { token: rider.token })).body.error.code).toBe('ACCOUNT_BLOCKED');
    expect((await set('blocked', admin.id)).body.error.code).toBe('OWN_ACCOUNT'); // no locking yourself out
    expect((await set('pending')).status).toBe(400);
  });

  it('finds people by name or email, in pages', async () => {
    const admin = await makeUser('admin');
    await pool.query("INSERT INTO users (role, name, email) SELECT 'customer', 'Findme ' || n, 'findme' || n || '@example.com' FROM generate_series(1, 5) n");
    const first = await get(admin, '/api/ops/users?q=FINDME&limit=3');
    const second = await get(admin, `/api/ops/users?q=findme&limit=3&after=${first.next}`);
    expect([first.users.length, second.users.length, second.next]).toEqual([3, 2, null]);
    expect(JSON.stringify(first)).not.toContain('password');
  });
});

it('shows everything that happened to an order, and who did it', async () => {
  const order = await makeOrder('ACCEPTED');
  await post(order.restaurant, `/api/orders/${order.id}/status`, { status: 'CANCELLED', reason: 'Out of rice' });
  const { events } = await get(order.admin, `/api/ops/orders/${order.id}/history`);
  expect(events).toMatchObject([{ type: 'STATUS_CHANGED', actor_id: order.restaurant.id, data: { to: 'CANCELLED', reason: 'Out of rice' } }]);
  expect(await get(order.customer, `/api/orders/${order.id}`)).toMatchObject({ cancel_reason: 'Out of rice', refund_owed: 240 });
  expect((await call('GET', `/api/ops/orders/${order.admin.id}/history`, { token: order.admin.token })).status).toBe(404);
});
