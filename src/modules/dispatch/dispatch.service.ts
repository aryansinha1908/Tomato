import { config } from '../../config/index.js';
import { pool, tx } from '../../infra/postgres.js';
import { nearby, type NearbyRider } from '../locations/location.store.js';
import { addEvent, lockOrder, releaseSlot } from '../orders/order.queries.js';
import { enqueueExpiry } from './dispatch.queue.js';

// Postgres decides, Redis suggests, BullMQ schedules. Everything here may run twice, or at the
// same time in two workers, and still sends one offer per order and never overfills a rider.
//
// Locks are always taken in the order: order, offer, rider. Each transaction touches one order
// and one rider, so two of them can never wait for each other forever.

/** Search wider the longer the food has been waiting. */
export const radiusKm = (waitedS: number) => (waitedS < 10 ? 3 : waitedS < 20 ? 5 : 8);

export type DispatchResult =
  | { result: 'offered'; riderId: string }
  | { result: 'no_rider' } // nobody nearby is free: sweep tries again
  | { result: 'done' }; // already offered, assigned or cancelled

const DONE = { result: 'done' } as const;

/** Job "dispatch": offers a READY order to the best free rider nearby. */
export async function dispatch(orderId: string): Promise<DispatchResult> {
  const { rows } = await pool.query<{ lat: number; lng: number; waited: number }>(
    `SELECT r.lat, r.lng, extract(epoch FROM now() - o.ready_at)::float AS waited
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`,
    [orderId],
  );
  const order = rows[0];
  if (!order) return DONE;
  return offerToBest(orderId, await nearby(order.lat, order.lng, radiusKm(order.waited)));
}

/** Riders with a free slot, those asked about this order least often first, then the nearest. */
export async function offerToBest(orderId: string, near: NearbyRider[]): Promise<DispatchResult> {
  const { rows: candidates } = await pool.query<NearbyRider>(
    `SELECT r.id, c.distance
       FROM unnest($2::uuid[], $3::int[]) AS c(id, distance)
       JOIN riders r ON r.id = c.id AND r.slots_used < r.capacity
       LEFT JOIN (SELECT rider_id, count(*) AS n FROM offers WHERE order_id = $1 GROUP BY rider_id) asked
              ON asked.rider_id = r.id
      ORDER BY coalesce(asked.n, 0), c.distance`,
    [orderId, near.map((r) => r.id), near.map((r) => r.distance)],
  );
  for (const rider of candidates) {
    const result = await sendOffer(orderId, rider);
    if (result) return result; // null: someone else just took that rider's last slot
  }
  return { result: 'no_rider' };
}

class RiderFull extends Error {}

async function sendOffer(orderId: string, rider: NearbyRider): Promise<DispatchResult | null> {
  try {
    const offerId = await tx(async (db) => {
      const order = await lockOrder(db, orderId);
      if (order?.status !== 'READY' || order.rider_id) return null;

      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
         VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 ms')
         ON CONFLICT DO NOTHING RETURNING id`, // offers_one_pending: another worker already offered it
        [orderId, rider.id, rider.distance, config.OFFER_TTL_MS],
      );
      const offer = rows[0];
      if (!offer) return null;

      // Reserve the slot now, not at accept. Otherwise a rider with 2 slots could be offered
      // 5 orders and have 3 of their accepts fail.
      const reserved = await db.query(
        'UPDATE riders SET slots_used = slots_used + 1 WHERE id = $1 AND slots_used < capacity',
        [rider.id],
      );
      if (!reserved.rowCount) throw new RiderFull(); // undoes the offer
      await addEvent(db, orderId, 'OFFER_SENT', { offer_id: offer.id, rider_id: rider.id });
      return offer.id;
    });
    if (!offerId) return DONE;

    // Too late to undo the offer, and no need to: without this job, sweep closes it.
    await enqueueExpiry(offerId).catch((err: Error) => console.error('Dispatch:', err.message));
    return { result: 'offered', riderId: rider.id };
  } catch (err) {
    if (err instanceof RiderFull) return null;
    throw err;
  }
}

/** Closes an offer nobody answered and frees the slot. Returns its order, or null if there was nothing to do. */
export async function closeOffer(offerId: string): Promise<string | null> {
  return tx(async (db) => {
    const found = await db.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id = $1', [offerId]);
    const orderId = found.rows[0]?.order_id;
    if (!orderId) return null;
    await lockOrder(db, orderId);

    // An accept running right now holds the lock. After it, the offer isn't PENDING, so nothing matches.
    const { rows } = await db.query<{ rider_id: string }>(
      `UPDATE offers SET status = 'EXPIRED'
        WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`,
      [offerId],
    );
    const riderId = rows[0]?.rider_id;
    if (!riderId) return null; // accepted, cancelled, or not due yet
    await releaseSlot(db, riderId);
    await addEvent(db, orderId, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: riderId });
    return orderId;
  });
}

/** Job "expire": the rider didn't answer in time, so ask the next one. */
export async function expire(offerId: string): Promise<void> {
  const orderId = await closeOffer(offerId);
  if (orderId) await dispatch(orderId);
}
