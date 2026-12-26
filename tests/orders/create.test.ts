import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { type Actor, eventTypes, makeMenuItem, makeOrder, makeUser } from '../helpers/fixtures.js';
import { forgetOldAddresses } from '../../src/modules/orders/privacy.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const testMode = serve(createApp({ evalHooks: true }));

function place(customer: Actor, body: unknown, key: string | null = randomUUID(), api = call) {
  return api('POST', '/api/orders', {
    token: customer.token,
    body,
    ...(key !== null && { headers: { 'idempotency-key': key } }),
  });
}

async function setup() {
  const customer = await makeUser('customer');
  const shop = await makeUser('restaurant');
  const dosa = await makeMenuItem(shop.id, 120);
  const body = { restaurant_id: shop.id, items: [{ menu_item_id: dosa, qty: 2 }], drop: { lat: 12.98, lng: 77.6 } };
  return { customer, shop, dosa, body };
}

const countOrders = async (customerId: string) =>
  Number((await pool.query('SELECT count(*) FROM orders WHERE customer_id = $1', [customerId])).rows[0].count);

describe('placing an order', () => {
  it('works out the total from menu prices, ignoring any price sent', async () => {
    const { customer, shop, dosa, body } = await setup();
    const res = await place(customer, { ...body, items: [{ menu_item_id: dosa, qty: 2, price: 1 }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: expect.any(String),
      status: 'PLACED',
      total: 240,
      customer_id: customer.id,
      restaurant_id: shop.id,
      rider_id: null,
      drop: { lat: 12.98, lng: 77.6 },
      items: [{ menu_item_id: dosa, name: 'Dosa', unit_price: 120, qty: 2 }],
      refund_due: false,
    });
    expect(res.body).not.toHaveProperty('idempotency_key');
    expect(await eventTypes(res.body.id)).toEqual(['ORDER_PLACED']);
  });

  it('needs an Idempotency-Key', async () => {
    const { customer, body } = await setup();
    const res = await place(customer, body, null);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await place(customer, body, 'has spaces')).status).toBe(400);
    expect((await place(customer, body, 'x'.repeat(256))).status).toBe(400);
  });

  it.each(['restaurant', 'rider', 'admin'] as const)('is only for customers, not a %s', async (role) => {
    const { body } = await setup();
    expect((await place(await makeUser(role), body)).status).toBe(403);
  });

  it.each([
    ['no restaurant', { restaurant_id: undefined }],
    ['an empty items list', { items: [] }],
    ['no items', { items: undefined }],
    ['a zero quantity', { items: [{ menu_item_id: randomUUID(), qty: 0 }] }],
    ['an item without menu_item_id', { items: [{ name: 'Dosa', price: 120, qty: 1 }] }],
    ['no drop location', { drop: undefined }],
    ['a latitude Redis cannot store', { drop: { lat: 86, lng: 77 } }],
  ])('rejects %s', async (_name, change) => {
    const { customer, body } = await setup();
    const res = await place(customer, { ...body, ...change });
    expect(res.status).toBe(400);
    expect(await countOrders(customer.id)).toBe(0);
  });

  it('rejects an unknown restaurant, and items from another menu or sold out', async () => {
    const { customer, body } = await setup();
    const unknown = await place(customer, { ...body, restaurant_id: randomUUID() });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe('UNKNOWN_RESTAURANT');

    const other = await makeUser('restaurant');
    const foreign = await makeMenuItem(other.id, 50);
    const soldOut = await makeMenuItem(body.restaurant_id, 50, false);
    const res = await place(customer, { ...body, items: [...body.items, { menu_item_id: foreign }, { menu_item_id: soldOut }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MENU_ITEM_UNAVAILABLE');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(['items.1.menu_item_id', 'items.2.menu_item_id']);
  });
});

describe('idempotency', () => {
  it('a retry with the same key and body returns the same order', async () => {
    const { customer, body } = await setup();
    const key = randomUUID();
    const first = await place(customer, body, key);
    const retry = await place(customer, body, key);
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(retry.body).toEqual(first.body);
    expect(await countOrders(customer.id)).toBe(1);
  });

  it('a retry with the same meaning but other field names or key order is the same request', async () => {
    const { customer, shop, dosa, body } = await setup();
    const key = randomUUID();
    const first = await place(customer, body, key);
    const reworded = {
      delivery_location: { longitude: 77.6, latitude: 12.98 },
      items: [{ quantity: 2, menuItemId: dosa }],
      restaurantId: shop.id,
    };
    const retry = await place(customer, reworded, key);
    expect(retry.status).toBe(201);
    expect(retry.body.id).toBe(first.body.id);
  });

  it('the same key with a different body is refused', async () => {
    const { customer, body } = await setup();
    const key = randomUUID();
    await place(customer, body, key);
    const res = await place(customer, { ...body, items: [{ ...body.items[0], qty: 3 }] }, key);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await countOrders(customer.id)).toBe(1);
  });

  it('keys belong to one customer: two customers may use the same one', async () => {
    const { customer, body } = await setup();
    const other = await makeUser('customer');
    const key = randomUUID();
    const a = await place(customer, body, key);
    const b = await place(other, body, key);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
  });

  it('50 requests with one key at the same moment make one order (5 rounds)', async () => {
    // A race doesn't happen every time, so try several times.
    for (let round = 0; round < 5; round++) {
      const { customer, body } = await setup();
      const key = randomUUID();
      const all = await Promise.all(Array.from({ length: 50 }, () => place(customer, body, key, testMode)));
      expect(all.map((r) => r.status)).toEqual(Array(50).fill(201));
      expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
      expect(await countOrders(customer.id)).toBe(1);
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM order_items WHERE order_id = $1', [all[0]!.body.id]);
      expect(rows[0].n).toBe(1);
    }
  });
});

describe('test mode (EVAL_HOOKS_ENABLED=true)', () => {
  it('accepts items with their own name and price', async () => {
    const [customer, shop] = [await makeUser('customer'), await makeUser('restaurant')];
    const res = await place(
      customer,
      { restaurant_id: shop.id, items: [{ name: 'Dosa', unit_price: 120, quantity: 2 }, { name: 'Tea', price: 30 }], drop: { lat: 12.9, lng: 77.5 } },
      randomUUID(),
      testMode,
    );
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(270);
    expect(res.body.items).toEqual([
      { menu_item_id: null, name: 'Dosa', unit_price: 120, qty: 2 },
      { menu_item_id: null, name: 'Tea', unit_price: 30, qty: 1 },
    ]);
  });

  it('fills in a missing drop (the restaurant) and missing items (one test item)', async () => {
    const [customer, shop] = [await makeUser('customer'), await makeUser('restaurant')];
    const res = await place(customer, { restaurantId: shop.id }, randomUUID(), testMode);
    expect(res.status).toBe(201);
    expect(res.body.drop).toEqual({ lat: 12.97, lng: 77.59 });
    expect(res.body.total).toBe(100);
  });

  it('still rejects what is clearly wrong', async () => {
    const { customer, shop } = await setup();
    for (const items of [[], [{ name: 'Dosa', price: -1 }], [{ name: 'Dosa', price: 10, qty: 0 }], [{ qty: 1 }]]) {
      const res = await place(customer, { restaurant_id: shop.id, items }, randomUUID(), testMode);
      expect(res.status).toBe(400);
    }
  });
});

describe('nothing the customer writes gets lost', () => {
  it('keeps the notes, for the kitchen and the assigned rider', async () => {
    const { customer, shop, body } = await setup();
    const res = await place(customer, { ...body, instructions: ' No peanuts, allergy! ' });
    expect(res.body.notes).toBe('No peanuts, allergy!');
    expect((await call('GET', `/api/orders/${res.body.id}`, { token: shop.token })).body.notes).toBe('No peanuts, allergy!');
  });

  it('refuses a field it does not know, and names it', async () => {
    const { customer, dosa, body } = await setup();
    const res = await place(customer, { ...body, tip: 20, items: [{ menu_item_id: dosa, qty: 1, spicy: true }] });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: 'tip', message: 'Unknown field' }, { path: 'items.0.spicy', message: 'Unknown field' }]);
    expect(await countOrders(customer.id)).toBe(0);
  });

  it('in test mode it goes on, and says what it ignored', async () => {
    const { customer, dosa, body } = await setup();
    const res = await place(customer, { ...body, tip: 20, items: [{ menu_item_id: dosa, count: 3 }] }, randomUUID(), testMode);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ total: 360, ignored_fields: ['tip'] });
    expect((await place(customer, body, randomUUID(), testMode)).body).not.toHaveProperty('ignored_fields');
  });
});

describe('orders that make no sense', () => {
  it.each([
    ['an address on another continent', { drop: { lat: 52.52, lng: 13.4 } }, 'TOO_FAR'],
    ['latitude and longitude swapped', { drop: { lat: 77.59, lng: 12.97 } }, 'TOO_FAR'],
  ])('%s', async (_name, change, code) => {
    const { customer, body } = await setup();
    const res = await place(customer, { ...body, ...change });
    expect([res.status, res.body.error.code]).toEqual([422, code]);
  });

  it('only free dishes: it would wait for a payment for ever', async () => {
    const { customer, shop, body } = await setup();
    const water = await makeMenuItem(shop.id, 0);
    expect((await place(customer, { ...body, items: [{ menu_item_id: water, qty: 1 }] })).body.error.code).toBe('NOTHING_TO_PAY');
  });

  it('invented dishes at a restaurant that has a menu, also in test mode', async () => {
    const { customer, shop, body } = await setup();
    const res = await place(customer, { ...body, restaurant_id: shop.id, items: [{ name: 'Gold', price: 1 }] }, randomUUID(), testMode);
    expect([res.status, res.body.error.code]).toEqual([422, 'MENU_ITEM_REQUIRED']);
  });

  it('a restaurant that is closed, not approved or blocked', async () => {
    const { customer, shop, body } = await setup();
    await pool.query('UPDATE restaurants SET accepting_orders = false WHERE id = $1', [shop.id]);
    expect((await place(customer, body)).body.error.code).toBe('RESTAURANT_CLOSED');
    await pool.query("UPDATE users SET status = 'pending' WHERE id = $1", [shop.id]);
    expect((await place(customer, body)).body.error.code).toBe('UNKNOWN_RESTAURANT');
  });
});

describe('who sees the address', () => {
  const EXACT = { lat: 12.9812, lng: 77.6034 };
  const dropSeenBy = async (orderId: string, who: Actor) => (await call('GET', `/api/orders/${orderId}`, { token: who.token })).body.drop;

  it('the customer, admins and the rider who carries it. Others see the area', async () => {
    const order = await makeOrder('READY', { offer: 'PENDING' });
    await pool.query("UPDATE orders SET drop_lat = $2, drop_lng = $3, notes = 'Ring twice' WHERE id = $1", [order.id, EXACT.lat, EXACT.lng]);
    const area = { lat: 12.98, lng: 77.6 };
    expect(await dropSeenBy(order.id, order.customer)).toEqual(EXACT);
    expect(await dropSeenBy(order.id, order.admin)).toEqual(EXACT);
    expect(await dropSeenBy(order.id, order.restaurant)).toEqual(area);
    expect(await dropSeenBy(order.id, order.rider)).toEqual(area); // only asked so far

    const offer = await pool.query('SELECT id FROM offers WHERE order_id = $1', [order.id]);
    const accepted = await call('POST', `/api/riders/${order.rider.id}/offers/${offer.rows[0].id}/accept`, { token: order.rider.token });
    expect(accepted.body).toMatchObject({ drop: EXACT, notes: 'Ring twice', pickup: { name: 'Test restaurant', lat: 12.97, lng: 77.59 } });
    for (const status of ['PICKED_UP', 'DELIVERED']) {
      expect(await dropSeenBy(order.id, order.rider)).toEqual(EXACT);
      await call('POST', `/api/orders/${order.id}/status`, { token: order.rider.token, body: { status } });
    }
    expect(await dropSeenBy(order.id, order.rider)).toEqual(area); // delivered: no list of home addresses
  });

  it('30 days later nobody needs it any more', async () => {
    const [old, recent, active] = [await makeOrder('DELIVERED'), await makeOrder('DELIVERED'), await makeOrder('ACCEPTED')];
    await pool.query("UPDATE orders SET drop_lat = $2, drop_lng = $3, notes = 'Ring twice' WHERE id = ANY($1::uuid[])", [[old.id, recent.id, active.id], EXACT.lat, EXACT.lng]);
    await pool.query("UPDATE orders SET placed_at = now() - interval '31 days' WHERE id = ANY($1::uuid[])", [[old.id, active.id]]);
    await pool.query("INSERT INTO order_events (order_id, type, data) VALUES ($1, 'SUPPORT_ANSWERED', '{\"question\": \"I am ill\"}')", [old.id]);
    await pool.query("UPDATE order_events SET created_at = now() - interval '31 days' WHERE order_id = $1", [old.id]);
    await forgetOldAddresses(pool);
    const { rows } = await pool.query('SELECT drop_lat, notes FROM orders WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)', [[old.id, recent.id, active.id]]);
    // Also the one that never ended.
    expect(rows).toEqual([{ drop_lat: 12.98, notes: null }, { drop_lat: EXACT.lat, notes: 'Ring twice' }, { drop_lat: 12.98, notes: null }]);
    expect((await pool.query('SELECT data FROM order_events WHERE order_id = $1', [old.id])).rows).toEqual([{ data: {} }]);
  });
});

describe('long lists', () => {
  it('come in pages without skipping or repeating an order, even while new ones arrive', async () => {
    const { customer, body } = await setup();
    const placed: string[] = [];
    for (let i = 0; i < 7; i++) placed.unshift((await place(customer, body)).body.id);
    const seen: string[] = [];
    let next: string | null = null;
    do {
      const page: { orders: { id: string }[]; next: string | null } = (await call('GET', `/api/orders?limit=3${next ? `&after=${next}` : ''}`, { token: customer.token })).body;
      seen.push(...page.orders.map((o) => o.id));
      next = page.next;
      await place(customer, body); // arrives on a page we already read
    } while (next);
    expect(seen).toEqual(placed);
  });

  it('can be filtered, but only within what you may see', async () => {
    const [mine, theirs] = [await makeOrder('CANCELLED'), await makeOrder('CANCELLED', { paid: false })];
    const list = async (query: string, who: Actor) =>
      (await call('GET', `/api/orders?${query}`, { token: who.token })).body.orders.map((o: { id: string }) => o.id);
    const both = `restaurant_id=${mine.restaurant.id}`;
    expect(await list(both, mine.admin)).toEqual([mine.id]);
    expect(await list(both, theirs.customer)).toEqual([]);
    const refunds = await list('refund_due=true', mine.admin);
    expect(refunds).toContain(mine.id);
    expect(refunds).not.toContain(theirs.id);
    expect(await list(`from=${new Date(Date.now() + 60_000).toISOString()}`, mine.admin)).toEqual([]);
    expect((await call('GET', '/api/orders?limit=101', { token: mine.admin.token })).status).toBe(400);
  });
});

describe('reading orders', () => {
  it('its customer, restaurant and admin can read it; others cannot', async () => {
    const order = await makeOrder('PLACED');
    for (const who of [order.customer, order.restaurant, order.admin]) {
      const res = await call('GET', `/api/orders/${order.id}`, { token: who.token });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: order.id, status: 'PLACED', total: 240 });
    }
    for (const role of ['customer', 'restaurant', 'rider'] as const) {
      const res = await call('GET', `/api/orders/${order.id}`, { token: (await makeUser(role)).token });
      expect(res.status).toBe(403);
    }
    expect((await call('GET', `/api/orders/${randomUUID()}`, { token: order.admin.token })).status).toBe(404);
  });

  it('a rider can read an order offered to them, and the one assigned to them', async () => {
    const offered = await makeOrder('READY', { offer: 'PENDING' });
    const assigned = await makeOrder('PICKED_UP');
    expect((await call('GET', `/api/orders/${offered.id}`, { token: offered.rider.token })).status).toBe(200);
    expect((await call('GET', `/api/orders/${assigned.id}`, { token: assigned.rider.token })).status).toBe(200);
  });

  it('lists only your own orders, newest first, filtered by status', async () => {
    const { customer, body } = await setup();
    const first = await place(customer, body);
    const second = await place(customer, body);
    await makeOrder('PLACED'); // someone else's
    const mine = await call('GET', '/api/orders', { token: customer.token });
    expect(mine.body.orders.map((o: { id: string }) => o.id)).toEqual([second.body.id, first.body.id]);
    const shop = await call('GET', `/api/orders?status=placed`, { token: (await makeUser('restaurant')).token });
    expect(shop.body.orders).toEqual([]);
  });
});

describe('what the second review found', () => {
  it('two notes are both kept, and two different addresses are an error', async () => {
    const { customer, body } = await setup();
    const both = await place(customer, { ...body, notes: 'Ring twice', instructions: 'Peanut allergy!' });
    expect(both.body.notes).toBe('Ring twice\nPeanut allergy!');
    const res = await place(customer, { ...body, location: { lat: 12.9, lng: 77.5 } });
    expect([res.status, res.body.error.details[0].path]).toEqual([400, 'drop']);
    expect((await place(customer, { ...body, location: body.drop })).status).toBe(201); // twice the same is fine
  });

  it('the door: the customer and their rider see it, the kitchen never does', async () => {
    const { customer, shop, body } = await setup();
    const { id } = (await place(customer, { ...body, delivery_address: 'Flat 4B, code 1234' })).body;
    const seenBy = async (who: Actor) => (await call('GET', `/api/orders/${id}`, { token: who.token })).body;
    expect((await seenBy(customer)).address).toBe('Flat 4B, code 1234');
    expect((await seenBy(shop)).address).toBeNull();
    const rider = await makeUser('rider');
    await pool.query("UPDATE orders SET status = 'READY', paid_at = now(), rider_id = $2, assigned_at = now(), promised_at = now() WHERE id = $1", [id, rider.id]);
    expect(await seenBy(rider)).toMatchObject({ address: 'Flat 4B, code 1234', promised_at: expect.any(String) });
    expect((await seenBy(shop)).promised_at).toBeNull(); // it would tell how far away the door is
  });

  it('a restaurant that moves or cooks slower does not change orders it already has', async () => {
    const { customer, shop, body } = await setup();
    const { id } = (await place(customer, body)).body;
    await pool.query('UPDATE restaurants SET lat = 12.5, lng = 77.1, prep_minutes = 90 WHERE id = $1', [shop.id]);
    expect((await call('GET', `/api/orders/${id}`, { token: customer.token })).body.pickup).toMatchObject({ lat: 12.97, lng: 77.59 });
  });

  it('every report is kept, and the customer sees the answer to it', async () => {
    const order = await makeOrder('DELIVERED');
    const path = `/api/orders/${order.id}/report`;
    const list = async (who: Actor) => call('GET', `${path}s`, { token: who.token });
    for (const message of ['It was cold', 'And the rider was rude', 'It was cold']) {
      expect((await call('POST', path, { token: order.customer.token, body: { message } })).status).toBe(202);
    }
    const { rows } = await pool.query("SELECT id FROM problems WHERE order_id = $1 AND data->>'message' = 'It was cold'", [order.id]);
    expect(rows).toHaveLength(1); // the same words are the same report
    await call('POST', `/api/ops/problems/${rows[0].id}/resolve`, { token: order.admin.token, body: { note: 'A regular', reply: 'Sorry! You get 100 rupees back.' } });
    expect((await list(order.customer)).body.reports).toEqual([
      { message: 'And the rider was rude', sent_at: expect.any(String), closed_at: null, reply: null },
      { message: 'It was cold', sent_at: expect.any(String), closed_at: expect.any(String), reply: 'Sorry! You get 100 rupees back.' },
    ]);
    expect((await list(await makeUser('customer'))).status).toBe(403);
  });

  it('forgetting an address also forgets what people wrote and what could tell the place', async () => {
    const order = await makeOrder('DELIVERED');
    await pool.query("UPDATE orders SET placed_at = now() - interval '31 days', promised_at = now(), address = 'Flat 4B', cancel_reason = 'I am ill' WHERE id = $1", [order.id]);
    await call('POST', `/api/orders/${order.id}/report`, { token: order.customer.token, body: { message: 'I am ill' } });
    await pool.query("UPDATE problems SET note = 'Is ill', reply = 'Get well' WHERE order_id = $1", [order.id]);
    await forgetOldAddresses(pool); // the address now, and what is new after 30 days of its own
    const read = async () => JSON.stringify((await pool.query('SELECT o.address, p.data, p.reply FROM orders o JOIN problems p ON p.order_id = o.id WHERE o.id = $1', [order.id])).rows);
    expect(await read()).toBe('[{"address":null,"data":{"message":"I am ill"},"reply":"Get well"}]');
    await pool.query("UPDATE problems SET created_at = now() - interval '31 days' WHERE order_id = $1", [order.id]);
    await pool.query("UPDATE order_events SET created_at = now() - interval '31 days' WHERE order_id = $1", [order.id]);
    await pool.query("INSERT INTO order_events (order_id, type, data, created_at) VALUES ($1, 'STATUS_CHANGED', '{\"to\": \"CANCELLED\", \"reason\": \"I am ill\"}', now() - interval '31 days')", [order.id]);
    await forgetOldAddresses(pool);
    const { rows } = await pool.query('SELECT to_jsonb(o) AS o, (SELECT jsonb_agg(p) FROM problems p WHERE order_id = o.id) AS p, (SELECT jsonb_agg(e) FROM order_events e WHERE order_id = o.id) AS e FROM orders o WHERE id = $1', [order.id]);
    expect(JSON.stringify(rows)).not.toMatch(/ ill|Flat 4B|Get well/);
    expect(rows[0].o).toMatchObject({ promised_at: null, address: null });
    expect(rows[0].e).toContainEqual(expect.objectContaining({ type: 'STATUS_CHANGED', data: { to: 'CANCELLED' } }));
  });

  it('strange input is a 400 or is repaired, never a 500', async () => {
    const { customer, body } = await setup();
    const list = async (query: string) => (await call('GET', `/api/orders?${query}`, { token: customer.token })).status;
    expect([await list('from=0000-01-01T00:00:00Z'), await list('to=9999-12-31T23:59:59Z'), await list('from=2026-01-01T00:00:00%2B23:59')]).toEqual([400, 400, 200]);
    const half = await call('POST', '/api/orders', {
      token: customer.token, headers: { 'idempotency-key': randomUUID() }, raw: JSON.stringify({ ...body, notes: 'X' }).replace('"X"', '"Half an emoji: \\ud83d"'),
    });
    expect([half.status, half.body.notes]).toEqual([201, 'Half an emoji: \ufffd']);
  });

  it('nobody can order at a restaurant, or with an account, that disappears in the same moment', async () => {
    for (let round = 0; round < 10; round++) {
      const { customer, shop, body } = await setup();
      const admin = await makeUser('admin');
      const [placed] = await Promise.all([
        place(customer, body),
        call('POST', `/api/ops/users/${shop.id}/status`, { token: admin.token, body: { status: 'blocked' } }),
      ]);
      if (placed.status !== 201) continue;
      // It was a moment faster, so blocking the restaurant cancelled it.
      expect((await call('GET', `/api/orders/${placed.body.id}`, { token: admin.token })).body.status).toBe('CANCELLED');
    }
  });
});
