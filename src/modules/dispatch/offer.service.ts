import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { checkStillActive } from '../auth/access.js';
import { goOffline } from '../locations/location.store.js';
import { metresBetween } from '../orders/eta.js';
import { addEvent, lockOrder, type OrderRow, releaseSlot, viewOrder } from '../orders/order.queries.js';
import { area } from '../orders/privacy.js';
import { announceOrder } from '../tracking/tracking.channel.js';

/** The offers this rider can still accept, with what they need to decide. The exact address comes after accepting. */
export async function listOffers(riderId: string) {
  const { rows } = await pool.query<{
    offer_id: string; order_id: string; expires_at: Date; distance_m: number | null; items: number;
    restaurant_id: string; name: string; lat: number; lng: number; drop_lat: number; drop_lng: number;
  }>(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, o.restaurant_id, u.name, o.pickup_lat AS lat, o.pickup_lng AS lng,
            o.drop_lat, o.drop_lng, (SELECT sum(qty)::int FROM order_items WHERE order_id = o.id) AS items
       FROM offers f
       JOIN orders o ON o.id = f.order_id
       JOIN users u ON u.id = o.restaurant_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map(({ offer_id, order_id, expires_at, distance_m, items, restaurant_id, name, lat, lng, ...o }) => {
    const drop = { lat: o.drop_lat, lng: o.drop_lng };
    return {
      offer_id,
      order_id,
      expires_at,
      pickup: { restaurant_id, name, lat, lng },
      distance_m, // from the rider to the restaurant
      drop_area: area(drop),
      trip_m: Math.round(metresBetween({ lat, lng }, drop) / 500) * 500, // exact metres would give the address away
      items,
    };
  });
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
        : new ApiError(409, 'OFFER_EXPIRED', 'This offer is no longer open');
    }

    await checkStillActive(db, riderId); // not blocked or deleted at this very moment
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
  return viewOrder(pool, order, { id: riderId, role: 'rider' });
}

/**
 * The rider says no, so the next one is asked now and not when the time is up. Declining an offer that has
 * run out or was cancelled also works: it is gone, as the rider wanted. Returns the order if it needs a new rider.
 */
export async function declineOffer(riderId: string, offerId: string): Promise<string | null> {
  return tx(async (db) => {
    const found = await db.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    const orderId = found.rows[0]?.order_id;
    if (!orderId) throw new ApiError(404, 'OFFER_NOT_FOUND', 'You have no offer with this id');
    await lockOrder(db, orderId);
    const declined = await db.query(
      "UPDATE offers SET status = 'DECLINED', responded_at = clock_timestamp() WHERE id = $1 AND status = 'PENDING'",
      [offerId],
    );
    if (!declined.rowCount) {
      const { rows } = await db.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offerId]);
      if (rows[0]!.status !== 'ACCEPTED') return null;
      throw new ApiError(409, 'OFFER_ACCEPTED', 'You already accepted this. To give the order back, use POST /api/orders/:id/unassign');
    }
    await releaseSlot(db, riderId);
    await addEvent(db, orderId, 'OFFER_DECLINED', { offer_id: offerId, rider_id: riderId }, riderId);
    return orderId;
  });
}

/** The rider stops work: no new offers, and the open ones go to others. Orders they accepted stay theirs. */
export async function stopWork(riderId: string): Promise<string[]> {
  // First, or the same rider could be asked again. Without Redis nobody is asked anyway, so go on.
  await goOffline(riderId).catch((err: Error) => console.error('Going offline:', err.message));
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM offers WHERE rider_id = $1 AND status = 'PENDING'", [riderId]);
  const orders: string[] = [];
  for (const offer of rows) {
    const orderId = await declineOffer(riderId, offer.id);
    if (orderId) orders.push(orderId);
  }
  return orders;
}
