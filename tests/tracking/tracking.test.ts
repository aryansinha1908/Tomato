import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { redis, subscriber } from '../../src/infra/redis.js';
import { acceptOffer } from '../../src/modules/dispatch/offer.service.js';
import { savePing } from '../../src/modules/locations/location.store.js';
import { announceOrderChanges } from '../../src/modules/tracking/tracking.channel.js';
import { SHOP, silentFor } from '../helpers/dispatch.js';
import { makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';
import { openStream } from '../helpers/stream.js';

const slow = serve(createApp({ evalHooks: false })); // the real 15 s heartbeat: only messages can wake it
const quick = serve(createApp({ evalHooks: false, tracking: { heartbeatMs: 50 } }));
const brief = serve(createApp({ evalHooks: false, tracking: { maxMs: 300 } }));

beforeAll(() => void announceOrderChanges());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const path = (orderId: string) => `/api/orders/${orderId}/track`;
const move = (orderId: string, token: string, status: string) =>
  slow('POST', `/api/orders/${orderId}/status`, { token, body: { status } });
const ping = (riderId: string, km: number) => savePing(riderId, SHOP.lat + km / 111.195, SHOP.lng, { check: false });
const subscriptions = async (channel: string) => ((await redis.pubsub('NUMSUB', channel)) as [string, number])[1];
const offerOf = async (orderId: string) =>
  (await pool.query<{ id: string }>('SELECT id FROM offers WHERE order_id = $1', [orderId])).rows[0]!.id;

describe('a delivery', () => {
  it('shows every step, in order, and then ends', async () => {
    const order = await makeOrder('ACCEPTED');
    const { rider, restaurant, customer } = order;
    const s = await openStream(slow.url(path(order.id)), customer.token);
    expect(s.res.headers.get('content-type')).toBe('text/event-stream');
    const first = await s.next((e) => e.type === 'snapshot');
    expect(first).toMatchObject({ order_id: order.id, status: 'ACCEPTED', rider_id: null, rider_online: false, location: null });

    await move(order.id, restaurant.token, 'READY');
    await s.next((e) => e.status === 'READY');
    await ping(rider.id, 2); // not their rider yet, so not shown
    await pool.query(
      "INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')",
      [order.id, rider.id],
    );
    await pool.query('UPDATE riders SET slots_used = 1 WHERE id = $1', [rider.id]);
    await acceptOffer(rider.id, await offerOf(order.id));
    const assigned = await s.next((e) => e.type === 'assigned');
    expect(assigned).toMatchObject({ rider_id: rider.id, rider_online: true });
    expect(assigned.location!.lat).toBeCloseTo(SHOP.lat + 2 / 111.195, 4);

    const etas = [assigned.eta_seconds!];
    for (const km of [1, 0]) {
      await ping(rider.id, km);
      const at = SHOP.lat + km / 111.195;
      etas.push((await s.next((e) => e.type === 'location' && Math.abs(e.location!.lat - at) < 1e-9)).eta_seconds!);
    }
    expect(etas[0]! > etas[1]! && etas[1]! > etas[2]!, `falls as the rider approaches: ${etas}`).toBe(true);

    await move(order.id, rider.token, 'PICKED_UP');
    await move(order.id, rider.token, 'DELIVERED');
    await s.ended();
    expect(s.types()).toEqual([
      'snapshot', 'READY', 'assigned', 'location', 'location', 'PICKED_UP', 'DELIVERED',
    ]);
    expect(s.events.at(-1)).toMatchObject({ eta_seconds: null, eta_at: null });

    // Nobody is listening any more, so the rider can't be followed after the delivery.
    await expect.poll(() => subscriptions(`rider:${rider.id}`)).toBe(0);
    await expect.poll(() => subscriptions(`order:${order.id}`)).toBe(0);
  });

  it('misses nothing when changes come faster than it reads', async () => {
    for (let i = 0; i < 10; i++) {
      const order = await makeOrder('READY', { offer: 'ACCEPTED' });
      const opening = openStream(slow.url(path(order.id)), order.customer.token);
      await move(order.id, order.rider.token, 'PICKED_UP'); // while the stream is still opening
      await move(order.id, order.rider.token, 'DELIVERED');
      const s = await opening;
      await s.ended();
      // The snapshot may already include some of them. After it, each comes exactly once.
      const all = ['READY', 'PICKED_UP', 'DELIVERED'];
      expect(s.events.map((e) => e.status)).toEqual(all.slice(all.indexOf(s.events[0]!.status)));
    }
  });

  it('a cancelled order ends the stream', async () => {
    const order = await makeOrder('PLACED');
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    await s.next((e) => e.type === 'snapshot');
    await move(order.id, order.customer.token, 'CANCELLED');
    await s.ended();
    expect(s.types()).toEqual(['snapshot', 'CANCELLED']);
  });
});

describe('who can watch', () => {
  it('the people of the order, and nobody else', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    for (const { token } of [order.customer, order.restaurant, order.rider, order.admin]) {
      const s = await openStream(slow.url(path(order.id)), token);
      await s.next((e) => e.type === 'snapshot');
      s.close();
    }
    for (const role of ['customer', 'restaurant', 'rider'] as const) {
      const res = await slow('GET', path(order.id), { token: (await makeUser(role)).token });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect((await slow('GET', path(order.id))).status).toBe(401);
    expect((await slow('GET', path(order.customer.id), { token: order.customer.token })).status).toBe(404);
    expect((await slow('GET', path('nonsense'), { token: order.customer.token })).status).toBe(400);
    await expect.poll(() => subscriptions(`order:${order.id}`)).toBe(0); // closing cleans up
  });

  it('two customers of one rider each see only their own order', async () => {
    const a = await makeOrder('READY', { offer: 'ACCEPTED' });
    const b = await makeOrder('READY', { offer: 'ACCEPTED' });
    await pool.query('UPDATE orders SET rider_id = $1 WHERE id = $2', [a.rider.id, b.id]);
    const [sa, sb] = await Promise.all([a, b].map((o) => openStream(slow.url(path(o.id)), o.customer.token)));
    await Promise.all([sa!, sb!].map((s) => s.next((e) => e.type === 'snapshot')));
    await expect.poll(() => subscriptions(`order:${b.id}`)).toBe(1);
    await move(a.id, a.rider.token, 'PICKED_UP');
    await move(a.id, a.rider.token, 'DELIVERED');
    await sa!.ended();
    await ping(a.rider.id, 1); // b still gets the rider they share
    await sb!.next((e) => e.type === 'location');
    expect(sb!.events.every((e) => e.order_id === b.id && e.status === 'READY')).toBe(true);
  });
});

describe('when things go wrong', () => {
  it('a change is still seen if its message was lost', async () => {
    const order = await makeOrder('ACCEPTED');
    const s = await openStream(quick.url(path(order.id)), order.customer.token);
    await s.next((e) => e.type === 'snapshot');
    vi.spyOn(redis, 'publish').mockRejectedValue(new Error('lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await move(order.id, order.restaurant.token, 'READY')).status).toBe(200);
    await s.next((e) => e.status === 'READY');
  });

  it('a change is seen even if Redis was slow to subscribe', async () => {
    const real = subscriber.subscribe.bind(subscriber);
    vi.spyOn(subscriber, 'subscribe').mockImplementation(
      (async (channel: string) => (await new Promise((r) => setTimeout(r, 1_500)), real(channel))) as never,
    );
    const order = await makeOrder('ACCEPTED');
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    await s.next((e) => e.type === 'snapshot');
    await new Promise((r) => setTimeout(r, 1_200));
    await move(order.id, order.restaurant.token, 'READY'); // its message reaches nobody
    await s.next((e) => e.status === 'READY', 2_000); // well before the 15 s heartbeat
  });

  it('works without Redis: no rider position, but the status', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(subscriber, 'subscribe').mockReturnValue(new Promise(() => {}) as never); // never answers
    vi.spyOn(redis, 'hmget').mockRejectedValue(new Error('down'));
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    const s = await openStream(quick.url(path(order.id)), order.customer.token);
    expect(await s.next((e) => e.type === 'snapshot')).toMatchObject({ location: null, rider_online: false });
    await move(order.id, order.rider.token, 'PICKED_UP');
    await s.next((e) => e.status === 'PICKED_UP');
  });

  it('says once that the rider is offline and keeps the last ETA', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await ping(order.rider.id, 2);
    const s = await openStream(quick.url(path(order.id)), order.customer.token);
    const before = await s.next((e) => e.type === 'snapshot');
    expect(before.rider_online).toBe(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    const offline = await s.next((e) => e.type === 'rider_offline');
    expect(offline).toMatchObject({ rider_online: false, eta_at: before.eta_at, location: before.location });
    await new Promise((r) => setTimeout(r, 200)); // several heartbeats
    expect(s.types()).toEqual(['snapshot', 'rider_offline']);
    await ping(order.rider.id, 1);
    expect(await s.next((e) => e.type === 'location')).toMatchObject({ rider_online: true });
  });

  it('moves the ETA back while no rider is found', async () => {
    const order = await makeOrder('READY');
    const s = await openStream(quick.url(path(order.id)), order.customer.token);
    const before = await s.next((e) => e.type === 'snapshot');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 300_000);
    const after = await s.next((e) => e.type === 'eta');
    expect(Date.parse(after.eta_at!) - Date.parse(before.eta_at!)).toBeGreaterThan(300_000);
  });
});

describe('reconnecting', () => {
  it('the stream ends by itself before the host cuts it, and a new one starts with a snapshot', async () => {
    const order = await makeOrder('ACCEPTED');
    const s = await openStream(brief.url(path(order.id)), order.customer.token);
    await s.ended(2_000);
    await move(order.id, order.restaurant.token, 'READY'); // while disconnected
    const again = await openStream(brief.url(path(order.id)), order.customer.token, { 'last-event-id': s.events[0]!.id! });
    expect((await again.next((e) => e.type === 'snapshot')).status).toBe('READY');
  });

  it('after the last event there is nothing to reconnect to', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await move(order.id, order.rider.token, 'PICKED_UP');
    await move(order.id, order.rider.token, 'DELIVERED');
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    await s.ended();
    expect(s.types()).toEqual(['snapshot']); // someone who opens it later still sees the result
    const again = await slow('GET', path(order.id), { token: order.customer.token, headers: { 'last-event-id': s.events[0]!.id! } });
    expect(again.status).toBe(204);
  });
});

it('accepting an order sets the promised time once', async () => {
  const order = await makeOrder('PLACED', { paid: true });
  await move(order.id, order.restaurant.token, 'ACCEPTED');
  const accepted = (await slow('GET', `/api/orders/${order.id}`, { token: order.customer.token })).body;
  // 15 min prep + 2 min finding a rider up to 3 km away + 2 min handover + 4.5 km at 25 km/h, with 30% extra for real roads
  const minutes = (Date.parse(accepted.promised_at) - Date.parse(accepted.accepted_at)) / 60_000;
  // is almost 33. Rounded up to 5 minutes, because the exact time would tell how far away the customer lives.
  expect(minutes).toBeCloseTo(35, 2);
  expect((await move(order.id, order.restaurant.token, 'READY')).body.promised_at).toBeNull(); // not even that
  expect((await slow('GET', `/api/orders/${order.id}`, { token: order.customer.token })).body.promised_at).toBe(accepted.promised_at);
});

const at = (km: number) => (e: { type: string; location: { lat: number } | null }) =>
  e.type === 'location' && Math.abs(e.location!.lat - (SHOP.lat + km / 111.195)) < 1e-6;

describe('who may see where the rider is', () => {
  /** Two orders on one rider: the second customer lives 5 km north of the first. */
  async function twoOrders() {
    const [mine, other] = [await makeOrder('PICKED_UP'), await makeOrder('PICKED_UP')];
    await pool.query('UPDATE orders SET rider_id = $2, drop_lat = $3, drop_lng = $4 WHERE id = $1', [other.id, mine.rider.id, SHOP.lat + 5 / 111.195, SHOP.lng]);
    return { mine, other };
  }

  it('not at the door of another customer', async () => {
    const { mine, other } = await twoOrders();
    await ping(mine.rider.id, 1);
    const [customer, admin] = [await openStream(quick.url(path(mine.id)), mine.customer.token), await openStream(quick.url(path(mine.id)), mine.admin.token)];
    await customer.next((e) => e.type === 'snapshot' && e.location !== null);
    await admin.next((e) => e.type === 'snapshot');
    await ping(mine.rider.id, 4.9); // 100 m from the other home
    await admin.next(at(4.9));
    const gone = await customer.next((e) => e.type === 'eta' && e.location === null);
    expect(gone.eta_at).toBe(customer.events[0]!.eta_at); // a new estimate would tell how far away the rider is
    await ping(mine.rider.id, 4);
    await customer.next(at(4));
    expect(customer.events.some(at(4.9))).toBe(false);

    // Also not when they start watching at that moment, or right after that delivery.
    await ping(mine.rider.id, 5);
    await move(other.id, mine.rider.token, 'DELIVERED');
    const late = await openStream(slow.url(path(mine.id)), mine.customer.token);
    expect((await late.next((e) => e.type === 'snapshot'))).toMatchObject({ location: null, rider_online: true });
  });

  it('the restaurant only until the pickup', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await ping(order.rider.id, 1);
    const s = await openStream(slow.url(path(order.id)), order.restaurant.token);
    expect((await s.next((e) => e.type === 'snapshot')).location).not.toBeNull();
    await move(order.id, order.rider.token, 'PICKED_UP');
    expect((await s.next((e) => e.status === 'PICKED_UP')).location).toBeNull();
    await ping(order.rider.id, 0.5);
    await move(order.id, order.rider.token, 'DELIVERED');
    await s.ended();
    expect(s.events.filter((e) => e.type === 'location')).toEqual([]);
  });

  it('not a rider who gave the order back', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await ping(order.rider.id, 1);
    const [rider, customer] = [await openStream(slow.url(path(order.id)), order.rider.token), await openStream(slow.url(path(order.id)), order.customer.token)];
    await rider.next((e) => e.type === 'snapshot');
    await customer.next((e) => e.type === 'snapshot');
    await slow('POST', `${path(order.id).replace('track', 'unassign')}`, { token: order.rider.token });
    await rider.ended();
    expect(await customer.next((e) => e.type === 'status')).toMatchObject({ status: 'READY', rider_id: null, rider_online: false, location: null });
    await ping(order.rider.id, 0.5);
    await move(order.id, order.admin.token, 'CANCELLED');
    await customer.ended();
    expect(customer.types()).toEqual(['snapshot', 'READY', 'CANCELLED']); // nothing about the old rider
  });
});

describe("a browser's EventSource, which can't send a header", () => {
  const ticketFor = (orderId: string, token: string) => slow('POST', `${path(orderId)}/ticket`, { token });

  it('gets in with a ticket for this order, and with nothing else', async () => {
    const [order, other] = [await makeOrder('ACCEPTED'), await makeOrder('ACCEPTED')];
    const { status, body } = await ticketFor(order.id, order.customer.token);
    expect([status, body.expires_in]).toEqual([201, 3_600]);
    const res = await fetch(slow.url(body.url), { signal: AbortSignal.timeout(2_000) });
    expect(res.status).toBe(200);
    await res.body!.cancel();
    const withTicket = async (orderId: string, ticket: string) => (await slow('GET', `${path(orderId)}?ticket=${ticket}`)).status;
    expect(await withTicket(other.id, body.ticket)).toBe(401);
    expect(await withTicket(order.id, order.customer.token)).toBe(401); // a login in a URL ends up in logs
    expect((await slow('GET', '/api/auth/me', { token: body.ticket })).status).toBe(401); // and a ticket is no login
    expect((await ticketFor(order.id, other.customer.token)).status).toBe(403);
  });
});

it('one user can only have 10 streams of an order open: the 11th ends the oldest', async () => {
  const order = await makeOrder('ACCEPTED');
  const watch = () => openStream(slow.url(path(order.id)), order.customer.token);
  const oldest = await watch();
  const others = await Promise.all(Array.from({ length: 9 }, watch));
  await openStream(slow.url(path(order.id)), order.restaurant.token); // someone else, so it doesn't count
  await watch();
  await oldest.ended();
  await move(order.id, order.restaurant.token, 'READY');
  await Promise.all(others.map((stream) => stream.next((e) => e.status === 'READY'))); // these go on
});

describe('what the second review found', () => {
  it('a restaurant learns when the rider reaches it, and nothing about the customer', async () => {
    const order = await makeOrder('READY', { offer: 'ACCEPTED' });
    await ping(order.rider.id, 1);
    const s = await openStream(slow.url(path(order.id)), order.restaurant.token);
    const { eta_seconds } = await s.next((e) => e.type === 'snapshot');
    expect(eta_seconds).toBeGreaterThan(150); // 1 km with 30% extra at 25 km/h is 187 s
    expect(eta_seconds).toBeLessThan(200);
    await move(order.id, order.rider.token, 'PICKED_UP');
    expect(await s.next((e) => e.status === 'PICKED_UP')).toMatchObject({ location: null, eta_seconds: null, eta_at: null });
  });

  it('two customers in the same street do not see the rider at each other\'s door', async () => {
    const [mine, other] = [await makeOrder('PICKED_UP'), await makeOrder('PICKED_UP')];
    const home = async (id: string, km: number) =>
      pool.query('UPDATE orders SET rider_id = $2, drop_lat = $3, drop_lng = $4 WHERE id = $1', [id, mine.rider.id, SHOP.lat + km / 111.195, SHOP.lng]);
    await home(mine.id, 3);
    await home(other.id, 3.2);
    const seen = async (km: number) => {
      await ping(mine.rider.id, km);
      const s = await openStream(slow.url(path(mine.id)), mine.customer.token);
      const { location } = await s.next((e) => e.type === 'snapshot');
      s.close();
      return location !== null;
    };
    expect([await seen(3.19), await seen(3), await seen(1)]).toEqual([false, true, true]);
  });

  it('a customer with several orders on one rider sees the rider, also at their own door', async () => {
    const [first, second] = [await makeOrder('PICKED_UP'), await makeOrder('PICKED_UP')];
    const same = async (column: string, value: string) => pool.query(`UPDATE orders SET ${column} = $2 WHERE id = $1`, [second.id, value]);
    await same('rider_id', first.rider.id);
    await pool.query('UPDATE orders SET drop_lat = $2, drop_lng = $3 WHERE id = ANY($1::uuid[])', [[first.id, second.id], SHOP.lat + 3 / 111.195, SHOP.lng]);
    const seen = async (km: number) => {
      await ping(first.rider.id, km);
      const s = await openStream(slow.url(path(first.id)), first.customer.token);
      const { location } = await s.next((e) => e.type === 'snapshot');
      s.close();
      return location !== null;
    };
    expect([await seen(2.9), await seen(3)]).toEqual([true, true]); // another customer, but the same door
    await pool.query('UPDATE orders SET drop_lat = $2 WHERE id = $1', [second.id, SHOP.lat + 4 / 111.195]);
    expect(await seen(4)).toBe(false); // another customer, elsewhere
    await same('customer_id', first.customer.id);
    expect(await seen(4)).toBe(true); // their own second order
  });

  it('a ping that arrives while the stream is busy is not lost', async () => {
    const order = await makeOrder('PICKED_UP');
    await ping(order.rider.id, 3);
    // The question for other homes takes long, and the rider pings again in the meantime.
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let asked = 0;
    vi.spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).includes("status = 'DELIVERED' AND delivered_at >") && ++asked === 2) {
        await ping(order.rider.id, 1);
        await sleep(200);
      }
      return query(...args);
    }) as never);
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    await s.next((e) => e.type === 'snapshot');
    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 11_000); // so that it asks again
    await ping(order.rider.id, 2);
    await s.next(at(1));
    expect(asked).toBeGreaterThanOrEqual(2);
  });

  it('an old position is not used for the arrival time', async () => {
    const order = await makeOrder('PICKED_UP');
    await ping(order.rider.id, 200); // 200 km away, but an hour ago
    await silentFor(order.rider.id, 3_600);
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    expect((await s.next((e) => e.type === 'snapshot')).eta_seconds).toBeLessThan(1_800);
  });

  it('ends for whoever is blocked or logs out, at the next heartbeat', async () => {
    const [a, b] = [await makeOrder('ACCEPTED'), await makeOrder('ACCEPTED')];
    const streams = await Promise.all([a, b].map((o) => openStream(quick.url(path(o.id)), o.customer.token)));
    await Promise.all(streams.map((s) => s.next((e) => e.type === 'snapshot')));
    await slow('POST', `/api/ops/users/${a.customer.id}/status`, { token: a.admin.token, body: { status: 'blocked' } });
    await slow('POST', '/api/auth/logout', { token: b.customer.token, body: { everywhere: true } });
    await Promise.all(streams.map((s) => s.ended(2_000)));
  });

  it('food that got lost: the customer sees that it is cooked again', async () => {
    const order = await makeOrder('PICKED_UP');
    const s = await openStream(slow.url(path(order.id)), order.customer.token);
    await s.next((e) => e.type === 'snapshot');
    await slow('POST', `/api/orders/${order.id}/unassign`, { token: order.admin.token });
    const again = await s.next((e) => e.status === 'ACCEPTED');
    expect(again).toMatchObject({ rider_id: null, location: null });
    expect(again.eta_seconds).toBeGreaterThan(15 * 60); // the whole cooking time
  });
});
