import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { onOrderChange, type OrderChange } from '../../src/modules/orders/order.events.js';
import { sign } from '../../src/modules/payments/signature.js';
import { eventTypes, makeOrder } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const secret = process.env.WEBHOOK_SECRET!;
const now = () => Math.floor(Date.now() / 1000);

const TOTAL = 240; // what makeOrder charges
const paidEvent = (orderId: string, { id = `evt_${randomUUID()}`, amount = TOTAL } = {}) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });

/** Sends exactly these bytes. `signature: null` leaves the header out. */
function send(raw: string, signature: string | null = sign(secret, Buffer.from(raw))) {
  return call('POST', '/api/payments/webhook', {
    raw,
    ...(signature !== null && { headers: { 'x-signature': signature } }),
  });
}

async function read(orderId: string) {
  const { rows } = await pool.query('SELECT status, paid_at FROM orders WHERE id = $1', [orderId]);
  const events = await pool.query('SELECT id FROM payment_events WHERE order_id = $1', [orderId]);
  return { status: rows[0].status, paid: rows[0].paid_at !== null, payments: events.rowCount };
}
const untouched = { status: 'PLACED', paid: false, payments: 0 };

describe('a valid payment', () => {
  it('marks the order paid, accepts it and tells listeners once', async () => {
    const seen: OrderChange[] = [];
    const stop = onOrderChange((c) => void seen.push(c));
    const order = await makeOrder('PLACED');
    const res = await send(paidEvent(order.id));
    stop();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, result: 'accepted' });
    expect(await read(order.id)).toEqual({ status: 'ACCEPTED', paid: true, payments: 1 });
    expect(await eventTypes(order.id)).toEqual(['PAYMENT_SUCCEEDED', 'STATUS_CHANGED']);
    expect(seen).toEqual([
      { orderId: order.id, from: 'PLACED', to: 'ACCEPTED', actorId: null, at: expect.any(Date) },
    ]);
  });

  it('checks the exact bytes sent, so spacing and key order do not matter', async () => {
    const order = await makeOrder('PLACED');
    const raw = `{\n  "data": { "amount": ${TOTAL}.0,   "order_id": "${order.id}" },\n  "note": "₹",\n  "type": "payment.succeeded", "id": "evt_${order.id}" }\n`;
    expect((await send(raw)).body.result).toBe('accepted');
  });

  it('works whatever the content type', async () => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id);
    const headers = { 'x-signature': sign(secret, Buffer.from(raw)), 'content-type': 'text/plain' };
    expect((await call('POST', '/api/payments/webhook', { raw, headers })).status).toBe(200);
  });

  it('is what lets the restaurant go on: unpaid is refused, paid is fine', async () => {
    const order = await makeOrder('PLACED');
    const move = (status: string) =>
      call('POST', `/api/orders/${order.id}/status`, { token: order.restaurant.token, body: { status } });
    expect((await move('ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    await send(paidEvent(order.id));
    expect((await move('ACCEPTED')).status).toBe(200);
    expect((await move('READY')).body.status).toBe('READY');
  });
});

describe('forged and old events change nothing', () => {
  it.each([
    ['no signature', () => null],
    ['an empty signature', () => ''],
    ['nonsense', () => 'hello'],
    ['no timestamp', (raw: string) => sign(secret, Buffer.from(raw)).split(',')[1]!],
    ['a short hash', (raw: string) => sign(secret, Buffer.from(raw)).slice(0, -2)],
    ['the wrong secret', (raw: string) => sign('another-secret-entirely', Buffer.from(raw))],
    ['a signature for another body', () => sign(secret, Buffer.from('{}'))],
    ['a new timestamp on an old signature', (raw: string) =>
      sign(secret, Buffer.from(raw), now() - 3600).replace(/^t=\d+/, `t=${now()}`)],
  ])('%s: 401', async (_name, signature) => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id);
    const res = await send(raw, signature(raw));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    expect(await read(order.id)).toEqual(untouched);
  });

  it('a body changed after signing: 401', async () => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id, { amount: 1 });
    const res = await send(raw.replace('"amount":1', `"amount":${TOTAL}`), sign(secret, Buffer.from(raw)));
    expect(res.status).toBe(401);
    expect(await read(order.id)).toEqual(untouched);
  });

  it.each([
    ['6 minutes old', -360, 401],
    ['6 minutes in the future', 360, 401],
    ['4 minutes old', -240, 200],
  ])('correctly signed but %s', async (_name, offset, status) => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id);
    const res = await send(raw, sign(secret, Buffer.from(raw), now() + offset));
    expect(res.status).toBe(status);
    if (status === 401) {
      expect(res.body.error.code).toBe('SIGNATURE_EXPIRED');
      expect(await read(order.id)).toEqual(untouched);
    }
  });
});

describe('repeated events', () => {
  it('the same event 10 times at once is applied once', async () => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id);
    const all = await Promise.all(Array.from({ length: 10 }, () => send(raw)));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(all.map((r) => r.body.result).sort()).toEqual(['accepted', ...Array(9).fill('duplicate')]);
    expect(await read(order.id)).toEqual({ status: 'ACCEPTED', paid: true, payments: 1 });
    expect(await eventTypes(order.id)).toEqual(['PAYMENT_SUCCEEDED', 'STATUS_CHANGED']);
  });

  it('a replay after the order moved on does not move it back', async () => {
    const order = await makeOrder('PLACED');
    const raw = paidEvent(order.id);
    await send(raw);
    await call('POST', `/api/orders/${order.id}/status`, { token: order.restaurant.token, body: { status: 'READY' } });
    expect((await send(raw)).body.result).toBe('duplicate');
    expect((await read(order.id)).status).toBe('READY');
  });

  it('two different payments for one order: the second is recorded for ops, nothing else', async () => {
    const order = await makeOrder('PLACED');
    const all = await Promise.all([send(paidEvent(order.id)), send(paidEvent(order.id))]);
    expect(all.map((r) => r.body.result).sort()).toEqual(['accepted', 'already_paid']);
    expect(await read(order.id)).toEqual({ status: 'ACCEPTED', paid: true, payments: 2 });
    expect(await eventTypes(order.id)).toEqual(['PAYMENT_SUCCEEDED', 'STATUS_CHANGED', 'EXTRA_PAYMENT']);
  });

  it('one event id used for two orders pays only one', async () => {
    const [a, b] = [await makeOrder('PLACED'), await makeOrder('PLACED')];
    const id = `evt_${randomUUID()}`;
    const all = await Promise.all([send(paidEvent(a.id, { id })), send(paidEvent(b.id, { id }))]);
    // Not "duplicate": this money was for another order, and somebody has to find out for which one.
    const [paid, refused] = [all.find((r) => r.status === 200)!, all.find((r) => r.status === 409)!];
    expect([paid.body.result, refused.body.error.code]).toEqual(['accepted', 'EVENT_ID_USED']);
    expect((await pool.query("SELECT kind FROM problems WHERE subject LIKE $1 || ' %'", [id])).rows).toEqual([{ kind: 'PAYMENT_REFUSED' }]);
  });
});

describe('signed, but not usable', () => {
  it.each([TOTAL - 1, TOTAL + 1, 0])('the wrong amount (%i): 422, but the money is remembered, and the right amount can follow', async (amount) => {
    const order = await makeOrder('PLACED');
    const id = `evt_${randomUUID()}`;
    const res = await send(paidEvent(order.id, { id, amount }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(await read(order.id)).toEqual({ status: 'PLACED', paid: false, payments: 1 });
    const owed = async () => (await pool.query('SELECT refund_owed FROM orders WHERE id = $1', [order.id])).rows[0].refund_owed;
    expect(await owed()).toBe(amount); // the provider has it, and the customer gets nothing for it
    const again = await Promise.all([1, 2, 3].map(() => send(paidEvent(order.id, { id, amount }))));
    expect(again.map((r) => r.status)).toEqual([422, 422, 422]); // still wrong, however often it comes
    expect(await owed()).toBe(amount);
    expect((await send(paidEvent(order.id, { id }))).body.result).toBe('accepted');
    expect(await owed()).toBe(0);
  });

  it('an unknown order: 404', async () => {
    expect((await send(paidEvent(randomUUID()))).status).toBe(404);
  });

  it('an event type we do not handle: 200, and ignored unless it is about money', async () => {
    const id = `evt_${randomUUID()}`;
    const other = (type: string) => send(JSON.stringify({ id, type, data: { card: '4242 4242 4242 4242' } }));
    expect((await other('customer.updated')).body.result).toBe('ignored');
    const res = await other('payment.disputed');
    expect([res.status, res.body.result]).toEqual([200, 'reported']);
    const { rows } = await pool.query('SELECT kind, data FROM problems WHERE subject = $1', [id]);
    expect(rows).toMatchObject([{ kind: 'PAYMENT_UNHANDLED' }]);
    expect(JSON.stringify(rows)).not.toContain('4242'); // only what we need, never the whole event
  });

  it.each([
    ['not JSON', 'hello'],
    ['an empty body', ''],
    ['not an object', 'null'],
    ['no id', JSON.stringify({ type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 1 } })],
    ['no data', JSON.stringify({ id: 'evt_1', type: 'payment.succeeded' })],
    ['a malformed order id', paidEvent('nope')],
    ['a text amount', paidEvent(randomUUID()).replace(`${TOTAL}`, `"${TOTAL}"`)],
  ])('%s: 400', async (_name, raw) => {
    expect((await send(raw)).status).toBe(400);
  });

  it('text Postgres cannot store is a 400, not a 500', async () => {
    const order = await makeOrder('PLACED');
    expect((await send(paidEvent(order.id, { id: 'evt_\u0000' }))).status).toBe(400);
    const res = await call('POST', `/api/orders/${order.id}/status`, {
      token: order.customer.token,
      body: { status: 'CANCELLED', reason: 'a\u0000b' },
    });
    expect(res.status).toBe(400);
    expect(await read(order.id)).toEqual(untouched);
  });
});

describe('payment and cancellation', () => {
  it('paid after it was cancelled: stays cancelled and shows refund_due', async () => {
    const order = await makeOrder('CANCELLED', { paid: false });
    expect((await send(paidEvent(order.id))).body.result).toBe('refund_due');
    const res = await call('GET', `/api/orders/${order.id}`, { token: order.customer.token });
    expect(res.body).toMatchObject({ status: 'CANCELLED', refund_due: true });
  });

  it('at the same moment: the money is never lost, whichever wins', async () => {
    for (let i = 0; i < 10; i++) {
      const order = await makeOrder('PLACED');
      const [payment, cancel] = await Promise.all([
        send(paidEvent(order.id)),
        call('POST', `/api/orders/${order.id}/status`, { token: order.customer.token, body: { status: 'CANCELLED' } }),
      ]);
      const after = await read(order.id);
      expect(after.paid).toBe(true);
      if (cancel.status === 200) {
        expect([after.status, payment.body.result]).toEqual(['CANCELLED', 'refund_due']);
      } else {
        expect([after.status, payment.body.result]).toEqual(['ACCEPTED', 'accepted']);
      }
    }
  });
});

describe('money that went wrong is never forgotten', () => {
  const problemsOf = async (subject: string) =>
    (await pool.query("SELECT kind, order_id, data FROM problems WHERE subject = $1 OR subject LIKE $1 || ' %' ORDER BY id", [subject])).rows;
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it('a wrong amount is refused, owed back, and a person can see it. Once, however often it is sent', async () => {
    const order = await makeOrder('PLACED');
    const id = `evt_${randomUUID()}`;
    expect((await send(paidEvent(order.id, { id, amount: 100 }))).status).toBe(422);
    for (let i = 0; i < 2; i++) expect((await send(paidEvent(order.id, { id, amount: 100 }))).status).toBe(422);
    expect(await problemsOf(id)).toMatchObject([{ kind: 'PAYMENT_REFUSED', order_id: order.id, data: { amount: 100 } }]);
    expect(await problemsOf(order.id)).toMatchObject([{ kind: 'REFUND_DUE', data: { amount: 100 } }]);
    expect(console.error).toHaveBeenCalledWith('ALERT:', expect.stringContaining(id));
  });

  it('a wrong and a right payment: the order goes on, and the wrong one is still owed back', async () => {
    const order = await makeOrder('PLACED');
    await send(paidEvent(order.id, { amount: 100 }));
    expect((await send(paidEvent(order.id))).body.result).toBe('accepted');
    const { body } = await call('GET', `/api/orders/${order.id}`, { token: order.customer.token });
    expect(body).toMatchObject({ status: 'ACCEPTED', refund_owed: 100 });
  });

  it('a payment for an order nobody knows', async () => {
    const id = `evt_${randomUUID()}`;
    expect((await send(paidEvent(randomUUID(), { id }))).status).toBe(404);
    expect(await problemsOf(id)).toMatchObject([{ kind: 'PAYMENT_REFUSED', order_id: null }]);
  });

  it('an amount no database column can hold is a 400, not a crash', async () => {
    const order = await makeOrder('PLACED');
    const id = `evt_${randomUUID()}`;
    expect((await send(paidEvent(order.id, { id, amount: 3_000_000_000 }))).status).toBe(400);
    expect(await problemsOf(id)).toMatchObject([{ kind: 'PAYMENT_REFUSED', order_id: order.id }]);
  });

  it('a failed payment is part of the history, so support can say so. Nobody is alarmed: cards fail all day', async () => {
    const order = await makeOrder('PLACED');
    const id = `evt_${randomUUID()}`;
    const res = await send(JSON.stringify({ id, type: 'payment.failed', data: { order_id: order.id, amount: TOTAL } }));
    expect([res.status, res.body.result]).toEqual([200, 'failed']);
    expect(await problemsOf(id)).toEqual([]);
    expect(await eventTypes(order.id)).toEqual(['PAYMENT_FAILED']);
    expect(await read(order.id)).toEqual(untouched);
  });

  it('a second payment is owed back, although the order goes on', async () => {
    const order = await makeOrder('PLACED');
    await send(paidEvent(order.id));
    const id = `evt_${randomUUID()}`;
    expect((await send(paidEvent(order.id, { id }))).body.result).toBe('already_paid');
    expect((await send(paidEvent(order.id, { id }))).body.result).toBe('duplicate'); // and not owed twice
    const { body } = await call('GET', `/api/orders/${order.id}`, { token: order.customer.token });
    expect(body).toMatchObject({ status: 'ACCEPTED', refund_due: true, refund_owed: TOTAL });
    expect(await problemsOf(id)).toMatchObject([{ kind: 'EXTRA_PAYMENT', order_id: order.id }]);
  });
});

it('while the secret is being replaced, one valid signature of two is enough', async () => {
  const order = await makeOrder('PLACED');
  const raw = paidEvent(order.id);
  const [t, good] = sign(secret, Buffer.from(raw)).split(',');
  expect((await send(raw, `${t},v1=${'0'.repeat(64)}`)).status).toBe(401);
  expect((await send(raw, `${t},v1=${'0'.repeat(64)},${good}`)).body.result).toBe('accepted');
});
