import { tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { emitOrderChange } from '../orders/order.events.js';
import { addEvent, lockOrder } from '../orders/order.queries.js';
import { applyTransition } from '../orders/order.service.js';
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

    const data = { event_id: event.id, amount };
    if (order.paid_at) {
      await addEvent(db, orderId, 'EXTRA_PAYMENT', data); // paid twice: ops must refund one
      return 'already_paid';
    }

    await db.query('UPDATE orders SET paid_at = now() WHERE id = $1', [orderId]);
    await addEvent(db, orderId, 'PAYMENT_SUCCEEDED', data);
    // Cancelled before the money arrived: it stays cancelled, and now shows refund_due.
    if (order.status !== 'PLACED') return 'refund_due';

    await applyTransition(db, order, 'ACCEPTED', null, { reason: 'Paid' });
    return 'accepted';
  });

  if (result === 'accepted') {
    await emitOrderChange({ orderId, from: 'PLACED', to: 'ACCEPTED', actorId: null, at: new Date() });
  }
  return result;
}
