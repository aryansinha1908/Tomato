import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import type { OrderStatus } from '../../src/modules/orders/order.schema.js';
import { eventTypes, makeOrder } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));

// The rules from the brief, written out again here on purpose: if the code's table
// drifts from them, this test fails.
const allowed: Record<string, string[]> = {
  'PLACED>ACCEPTED': ['restaurant'],
  'ACCEPTED>READY': ['restaurant'],
  'READY>PICKED_UP': ['rider'],
  'PICKED_UP>DELIVERED': ['rider'],
  'PLACED>CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED>CANCELLED': ['restaurant', 'admin'],
  'READY>CANCELLED': ['admin'],
};
const statuses: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
const roles = ['customer', 'restaurant', 'rider', 'admin'] as const;

// Can this role ever move an order into `to`? Then repeating it is a harmless retry.
const reaches = (to: string, role: string) =>
  Object.entries(allowed).some(([pair, by]) => pair.endsWith(`>${to}`) && by.includes(role));

// In these tests a rider is assigned from READY on. Any other rider is turned away first.
const riderAssigned = (from: OrderStatus) => ['READY', 'PICKED_UP', 'DELIVERED'].includes(from);

function expected(from: OrderStatus, to: OrderStatus, role: string) {
  if (role === 'rider' && !riderAssigned(from)) return 'not assigned';
  if (allowed[`${from}>${to}`]?.includes(role)) return 'moves';
  if (from === to && reaches(to, role)) return 'unchanged';
  return allowed[`${from}>${to}`] ? 'forbidden' : 'illegal';
}

const cases = statuses.flatMap((from) =>
  statuses.flatMap((to) => roles.map((role) => [from, to, role, expected(from, to, role)] as const)),
);

describe('every from/to pair, for every role', () => {
  it.each(cases)('%s → %s by %s: %s', async (from, to, role, outcome) => {
    // Paid, and for READY a rider has accepted it, so only the rules decide.
    const order = await makeOrder(from, { paid: true, offer: from === 'READY' ? 'ACCEPTED' : undefined });
    const before = await eventTypes(order.id);
    const res = await call('POST', `/api/orders/${order.id}/status`, {
      token: order[role].token,
      body: { status: to },
    });
    const { rows } = await pool.query('SELECT status FROM orders WHERE id = $1', [order.id]);
    const after = await eventTypes(order.id);

    if (outcome === 'moves') {
      expect(res.status).toBe(200);
      expect(res.body.status).toBe(to);
      expect(rows[0].status).toBe(to);
      expect(after.slice(before.length)[0]).toBe('STATUS_CHANGED');
      return;
    }
    expect(rows[0].status).toBe(from); // nothing changed
    expect(after).toEqual(before);
    if (outcome === 'unchanged') {
      expect(res.status).toBe(200);
      expect(res.body.status).toBe(from);
    } else {
      const code = { illegal: 'ILLEGAL_TRANSITION', forbidden: 'FORBIDDEN', 'not assigned': 'NOT_ASSIGNED_RIDER' }[outcome];
      expect(res.status).toBe(outcome === 'illegal' ? 409 : 403);
      expect(res.body.error.code).toBe(code);
    }
  });

  it('covers every case: 144, of which 10 move the order', () => {
    expect(cases).toHaveLength(144);
    expect(cases.filter((c) => c[3] === 'moves')).toHaveLength(10);
  });
});
