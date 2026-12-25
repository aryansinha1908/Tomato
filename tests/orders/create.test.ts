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
    await forgetOldAddresses(pool);
    const { rows } = await pool.query('SELECT drop_lat, notes FROM orders WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)', [[old.id, recent.id, active.id]]);
    expect(rows).toEqual([{ drop_lat: 12.98, notes: null }, { drop_lat: EXACT.lat, notes: 'Ring twice' }, { drop_lat: EXACT.lat, notes: 'Ring twice' }]);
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
