import { tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { reportProblem } from '../ops/problems.js';
import { addEvent, lockOrder } from '../orders/order.queries.js';
import { announceChange, applyTransition } from '../orders/order.service.js';
import type { PaymentSucceeded, WebhookResult } from './payment.schema.js';

/** Applies a verified payment once, however many times the provider sends it. */
export async function recordPayment(event: PaymentSucceeded): Promise<WebhookResult> {
  const { order_id: orderId, amount } = event.data;

  const result = await tx(async (db): Promise<WebhookResult> => {
    // The same lock as a status change, so a payment and a cancellation take turns.
    const order = await lockOrder(db, orderId);
    if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

    // The event id is the primary key, so a repeated event inserts nothing.
    const { rowCount } = await db.query(
      `INSERT INTO payment_events (id, type, order_id, amount) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, event.type, orderId, amount],
    );
    if (!rowCount) return 'duplicate';

    // Throwing undoes the insert above, so a corrected event with this id can still succeed.
    if (amount !== order.total) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', `The order total is ${order.total}, not ${amount}`);
    }

    // Paid twice, or cancelled before the money arrived: we owe this payment back.
    const oweIt = order.paid_at !== null || order.status !== 'PLACED';
    await db.query('UPDATE orders SET paid_at = coalesce(paid_at, now()), refund_owed = refund_owed + $2 WHERE id = $1', [
      orderId,
      oweIt ? amount : 0,
    ]);
    const data = { event_id: event.id, amount };
    await addEvent(db, orderId, order.paid_at ? 'EXTRA_PAYMENT' : 'PAYMENT_SUCCEEDED', data);
    if (order.paid_at) return 'already_paid';
    if (oweIt) return 'refund_due';

    await applyTransition(db, { ...order, paid_at: new Date() }, 'ACCEPTED', null, { reason: 'Paid' });
    return 'accepted';
  });

  if (result === 'accepted') announceChange(orderId, 'PLACED', 'ACCEPTED', null);
  if (result === 'already_paid') await reportProblem('EXTRA_PAYMENT', { subject: event.id, orderId, data: { amount } });
  return result;
}
