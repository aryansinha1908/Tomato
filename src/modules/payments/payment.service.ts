import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { reportProblem } from '../ops/problems.js';
import { addEvent, lockOrder, settle } from '../orders/order.queries.js';
import { announceChange, applyTransition } from '../orders/order.service.js';
import type { PaymentSucceeded, WebhookResult } from './payment.schema.js';

type Outcome = { result: WebhookResult; refuse?: ApiError; odd?: string };

/** Applies a verified payment once, however many times the provider sends it. */
export async function recordPayment(event: PaymentSucceeded): Promise<WebhookResult> {
  const { order_id: orderId, amount } = event.data;

  const wrongAmount = (total: number): Outcome => ({
    result: 'refund_due',
    refuse: new ApiError(422, 'AMOUNT_MISMATCH', `The order total is ${total}, not ${amount}`),
  });

  const { result, refuse, odd } = await tx(async (db): Promise<Outcome> => {
    // The same lock as a status change, so a payment and a cancellation take turns.
    const order = await lockOrder(db, orderId);
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    // The event id is the primary key, so a repeated event inserts nothing.
    const { rowCount: isNew } = await db.query(
      `INSERT INTO payment_events (id, type, order_id, amount) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, event.type, orderId, amount],
    );
    if (!isNew) {
      const { rows } = await db.query<{ order_id: string; amount: number }>('SELECT order_id, amount FROM payment_events WHERE id = $1', [event.id]);
      const before = rows[0]!;
      // A repeat says the same thing again. This one is about other money, so it mustn't disappear as a "duplicate".
      if (before.order_id !== orderId) {
        throw new ApiError(409, 'EVENT_ID_USED', 'This event id was already used for another order. Every payment has its own id');
      }
      if (before.amount === amount) return amount === order.total ? { result: 'duplicate' } : wrongAmount(order.total);
      if (before.amount === order.total) return { result: 'duplicate', odd: `Sent again with ${amount} instead of ${before.amount}` };
      await db.query('UPDATE payment_events SET amount = $2 WHERE id = $1', [event.id, amount]); // corrects a wrong amount
    }

    if (amount !== order.total) {
      // The order stays unpaid, but the provider has this money, so we owe it back.
      await addEvent(db, orderId, 'PAYMENT_REFUSED', { event_id: event.id, amount });
      await settle(db, orderId);
      return wrongAmount(order.total);
    }

    await addEvent(db, orderId, order.paid_at ? 'EXTRA_PAYMENT' : 'PAYMENT_SUCCEEDED', { event_id: event.id, amount });
    if (!order.paid_at) await db.query('UPDATE orders SET paid_at = now() WHERE id = $1', [orderId]);
    const accepted = !order.paid_at && order.status === 'PLACED';
    if (accepted) await applyTransition(db, { ...order, paid_at: new Date() }, 'ACCEPTED', null, { reason: 'Paid' });
    await settle(db, orderId); // paid twice, or cancelled before the money arrived: we owe it back
    return { result: accepted ? 'accepted' : order.paid_at ? 'already_paid' : 'refund_due' };
  });

  if (refuse) throw refuse; // only now: throwing inside would undo what we just wrote down
  if (result === 'accepted') announceChange(orderId, 'PLACED', 'ACCEPTED', null);
  if (odd) await reportProblem('PAYMENT_REFUSED', { subject: event.id, orderId, data: { why: odd } });
  if (result === 'already_paid') await reportProblem('EXTRA_PAYMENT', { subject: event.id, orderId, data: { amount } });
  return result;
}

/** The provider says that a payment didn't work. The customer can try again, and support can tell them. */
export async function recordFailure(orderId: string, facts: object): Promise<void> {
  await pool.query(
    `INSERT INTO order_events (order_id, type, data)
     SELECT id, 'PAYMENT_FAILED', $2 FROM orders o WHERE id = $1
        AND (SELECT count(*) FROM order_events WHERE order_id = o.id AND type = 'PAYMENT_FAILED') < 20`,
    [orderId, facts],
  );
}
