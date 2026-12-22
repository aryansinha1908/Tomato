import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { type OrderChange, onOrderChange } from '../../src/modules/orders/order.events.js';
import { eventTypes, makeOrder, makeUser, slotsUsed } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const move = (orderId: string, token: string, status: string) =>
  call('POST', `/api/orders/${orderId}/status`, { token, body: { status } });

let stop = () => {};
afterEach(() => stop());
function recordChanges() {
  const seen: OrderChange[] = [];
  stop = onOrderChange((c) => void seen.push(c));
  return seen;
}

describe('payment', () => {
  it('a restaurant cannot accept an unpaid order', async () => {
    const order = await makeOrder('PLACED', { paid: false });
    const res = await move(order.id, order.restaurant.token, 'ACCEPTED');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('accepting an order the payment webhook already accepted is a harmless 200', async () => {
    const order = await makeOrder('ACCEPTED');
    const res = await move(order.id, order.restaurant.token, 'ACCEPTED');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACCEPTED');
    expect(await eventTypes(order.id)).toEqual([]);
  });
});

describe('who may change it', () => {
  it("another customer or restaurant can't", async () => {
    const order = await makeOrder('PLACED');
    const stranger = await makeUser('customer');
    const otherShop = await makeUser('restaurant');
    expect((await move(order.id, stranger.token, 'CANCELLED')).status).toBe(403);
    expect((await move(order.id, otherShop.token, 'CANCELLED')).status).toBe(403);
  });

  it('only the assigned rider can pick up', async () => {
    const waiting = await makeOrder('READY'); // no rider yet
    const assigned = await makeOrder('READY', { offer: 'ACCEPTED' });
    const other = await makeUser('rider');
    for (const [orderId, token] of [
      [waiting.id, waiting.rider.token],
      [assigned.id, other.token],
    ] as const) {
      const res = await move(orderId, token, 'PICKED_UP');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('NOT_ASSIGNED_RIDER');
    }
    expect((await move(assigned.id, assigned.rider.token, 'PICKED_UP')).status).toBe(200);
  });
});

describe('input', () => {
  it('accepts lower case and records the reason', async () => {
    const order = await makeOrder('PLACED');
    const res = await call('POST', `/api/orders/${order.id}/status`, {
      token: order.customer.token,
      body: { status: 'cancelled', reason: 'Ordered by mistake' },
    });
    expect(res.body.status).toBe('CANCELLED');
    const { rows } = await pool.query("SELECT data FROM order_events WHERE order_id = $1", [order.id]);
    expect(rows[0].data).toEqual({ from: 'PLACED', to: 'CANCELLED', reason: 'Ordered by mistake' });
  });

  it.each([
    ['an unknown order', '3f0c5c1e-6a51-4a0e-9d57-0c3a2d1b7e11', { status: 'READY' }, 404],
    ['a malformed id', 'not-a-uuid', { status: 'READY' }, 400],
    ['an unknown status', null, { status: 'COOKING' }, 400],
    ['no status', null, {}, 400],
  ])('rejects %s', async (_name, id, body, status) => {
    const order = await makeOrder('ACCEPTED');
    const res = await call('POST', `/api/orders/${id ?? order.id}/status`, { token: order.restaurant.token, body });
    expect(res.status).toBe(status);
  });

  it('needs a login', async () => {
    const order = await makeOrder('ACCEPTED');
    expect((await call('POST', `/api/orders/${order.id}/status`, { body: { status: 'READY' } })).status).toBe(401);
  });
});

describe('rider slots', () => {
  it('delivering frees the slot', async () => {
    const order = await makeOrder('PICKED_UP');
    expect(await slotsUsed(order.rider.id)).toBe(1);
    await move(order.id, order.rider.token, 'DELIVERED');
    expect(await slotsUsed(order.rider.id)).toBe(0);
  });

  it.each(['PENDING', 'ACCEPTED'] as const)('cancelling with a %s offer cancels it and frees the slot', async (offer) => {
    const order = await makeOrder('READY', { offer });
    const res = await move(order.id, order.admin.token, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(await slotsUsed(order.rider.id)).toBe(0);
    const { rows } = await pool.query('SELECT status FROM offers WHERE order_id = $1', [order.id]);
    expect(rows).toEqual([{ status: 'CANCELLED' }]);
    expect(await eventTypes(order.id)).toEqual(['STATUS_CHANGED', 'OFFER_CANCELLED']);
  });
});

describe('refunds', () => {
  it('flags a refund only when a paid order is cancelled', async () => {
    const paid = await makeOrder('PLACED', { paid: true });
    const unpaid = await makeOrder('PLACED', { paid: false });
    expect((await move(paid.id, paid.customer.token, 'CANCELLED')).body.refund_due).toBe(true);
    expect((await move(unpaid.id, unpaid.customer.token, 'CANCELLED')).body.refund_due).toBe(false);
  });
});

describe('announcing changes', () => {
  it('tells listeners once, after the commit, and not for repeats or refusals', async () => {
    const seen = recordChanges();
    const order = await makeOrder('ACCEPTED');
    await move(order.id, order.customer.token, 'READY'); // refused
    await move(order.id, order.restaurant.token, 'READY');
    await move(order.id, order.restaurant.token, 'READY'); // repeat
    expect(seen).toEqual([
      { orderId: order.id, from: 'ACCEPTED', to: 'READY', actorId: order.restaurant.id, at: expect.any(Date) },
    ]);
  });

  it('a failing listener does not fail the request', async () => {
    stop = onOrderChange(() => {
      throw new Error('Redis is down');
    });
    const order = await makeOrder('ACCEPTED');
    const res = await move(order.id, order.restaurant.token, 'READY');
    expect(res.status).toBe(200);
  });
});

describe('at the same moment', () => {
  it('10 identical requests make one change', async () => {
    const seen = recordChanges();
    const order = await makeOrder('ACCEPTED');
    const all = await Promise.all(Array.from({ length: 10 }, () => move(order.id, order.restaurant.token, 'READY')));
    expect(all.every((r) => r.status === 200 && r.body.status === 'READY')).toBe(true);
    expect(await eventTypes(order.id)).toEqual(['STATUS_CHANGED']);
    expect(seen).toHaveLength(1);
  });

  it('READY and CANCELLED together: exactly one wins', async () => {
    // A restaurant may cancel an ACCEPTED order but not a READY one, so only one can succeed.
    for (let i = 0; i < 10; i++) {
      const order = await makeOrder('ACCEPTED');
      const [ready, cancel] = await Promise.all([
        move(order.id, order.restaurant.token, 'READY'),
        move(order.id, order.restaurant.token, 'CANCELLED'),
      ]);
      const winner = ready.status === 200 ? 'READY' : 'CANCELLED';
      expect([ready.status, cancel.status].filter((s) => s === 200)).toHaveLength(1);
      const { rows } = await pool.query('SELECT status FROM orders WHERE id = $1', [order.id]);
      expect(rows[0].status).toBe(winner);
      expect(await eventTypes(order.id)).toEqual(['STATUS_CHANGED']);
    }
  });
});
