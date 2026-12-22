import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { addEvent, loadItems, lockOrder, type OrderRow, toView } from '../orders/order.queries.js';
import { announceOrder } from '../tracking/tracking.channel.js';

/** The offers this rider can still accept. */
export async function listOffers(riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
  const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
      WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [riderId],
  );
  return rows;
}

/** Gives the order to this rider, if the offer is still open. The only place a rider is assigned. */
export async function acceptOffer(riderId: string, offerId: string) {
  const order = await tx(async (db) => {
    const found = await db.query<{ order_id: string }>(
      'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2',
      [offerId, riderId],
    );
    const orderId = found.rows[0]?.order_id;
    if (!orderId) throw new ApiError(404, 'OFFER_NOT_FOUND', 'You have no offer with this id');
    const locked = (await lockOrder(db, orderId))!;

    // The database clock decides, so a late accept fails even if the expiry job hasn't run yet.
    const accepted = await db.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
        WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [offerId],
    );
    if (!accepted.rowCount) {
      const { rows } = await db.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offerId]);
      if (rows[0]!.status === 'ACCEPTED') return locked; // the rider's app retried: same answer
      throw rows[0]!.status === 'CANCELLED'
        ? new ApiError(409, 'OFFER_CANCELLED', 'This order was cancelled')
        : new ApiError(409, 'OFFER_EXPIRED', 'This offer has expired');
    }

    // The slot was already reserved when the offer was sent.
    const { rows } = await db.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp()
        WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`,
      [orderId, riderId],
    );
    // Can't happen while offers are closed properly. If it ever does, this undoes the accept.
    if (!rows[0]) throw new ApiError(409, 'ORDER_UNAVAILABLE', 'This order is no longer available');
    await addEvent(db, orderId, 'RIDER_ASSIGNED', { offer_id: offerId, rider_id: riderId }, riderId);
    return rows[0];
  });
  await announceOrder(order.id); // the customer sees their rider
  const items = await loadItems(pool, [order.id]);
  return toView(order, items.get(order.id)!);
}
