import { config } from '../../config/index.js';
import { pool, tx } from '../../infra/postgres.js';
import { nearby, type NearbyRider } from '../locations/location.store.js';
import { FIRST_SEARCH_KM } from '../orders/eta.js';
import { addEvent, lockOrder, releaseSlot } from '../orders/order.queries.js';
import { enqueueExpiry } from './dispatch.queue.js';

// Postgres decides, Redis suggests, BullMQ schedules. Everything here may run twice, or at the
// same time in two workers, and still sends one offer per order and never overfills a rider.
//
// Locks are always taken in the order: order, offer, rider. Each transaction touches one order
// and one rider, so two of them can never wait for each other forever.

/** Search wider the longer the food has been waiting. */
export const radiusKm = (waitedS: number) => (waitedS < 10 ? FIRST_SEARCH_KM : waitedS < 20 ? 5 : 8);

export type DispatchResult =
  | { result: 'offered'; riderId: string }
  | { result: 'no_rider' } // nobody nearby is free: sweep tries again
  | { result: 'done' }; // already offered, assigned or cancelled, or it's another order's turn

const DONE = { result: 'done' } as const;

/** Job "dispatch": offers a READY order to the best free rider nearby. */
export async function dispatch(orderId: string): Promise<DispatchResult> {
  const { rows } = await pool.query<{ lat: number; lng: number; waited: number; must_queue: boolean }>(
    `SELECT o.pickup_lat AS lat, o.pickup_lng AS lng, extract(epoch FROM now() - o.ready_at)::float AS waited,
            -- Food nearby that has waited longer goes first. The sweep serves them in order, every second.
            EXISTS (SELECT 1 FROM orders w
                     WHERE w.status = 'READY' AND w.rider_id IS NULL AND w.ready_at < o.ready_at
                       AND w.ready_at < now() - interval '1 second'
                       AND abs(w.pickup_lat - o.pickup_lat) < 0.07 -- 8 km
                       AND abs(w.pickup_lng - o.pickup_lng) * cos(radians(o.pickup_lat)) < 0.07
                       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = w.id AND f.status = 'PENDING')
                   ) AS must_queue
       FROM orders o WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`,
    [orderId],
  );
  const order = rows[0];
  if (!order || order.must_queue) return DONE;
  const km = radiusKm(order.waited);
  const near = (await nearby([order], km))(order, km);
  return offerToBest(orderId, rank(orderId, near, await statsOf([orderId], near.map((r) => r.id))));
}

/** What Postgres knows about the riders Redis suggests. */
export type RiderStats = {
  // Only active riders with a free slot are in here. `ignored`: offers they let run out since they last took one.
  // `proven`: they took one today.
  riders: Map<string, { free: number; ignored: number; proven: boolean }>;
  asked: Map<string, { times: number; skip: boolean }>; // key: order and rider
  unanswered: Map<string, number>; // how many offers of this order ran out
};
const pair = (orderId: string, riderId: string) => `${orderId} ${riderId}`;

export async function statsOf(orderIds: string[], riderIds: string[]): Promise<RiderStats> {
  const [riders, asked] = await Promise.all([
    pool.query<{ id: string; free: number; ignored: number; proven: boolean }>(
      `SELECT r.id, r.capacity - r.slots_used AS free, took.last IS NOT NULL AS proven,
              -- Saying no at the last moment costs as much time as saying nothing.
              (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id
                  AND f.created_at > coalesce(took.last, now() - interval '12 hours')
                  AND (f.status = 'EXPIRED' OR (f.status = 'DECLINED' AND f.responded_at - f.created_at > (f.expires_at - f.created_at) / 2))
              ) AS ignored
         FROM riders r JOIN users u ON u.id = r.id
         CROSS JOIN LATERAL (
           SELECT max(created_at) AS last FROM offers
            WHERE rider_id = r.id AND created_at > now() - interval '12 hours'
              AND responded_at IS NOT NULL AND status IN ('ACCEPTED', 'CANCELLED')) took
        WHERE r.id = ANY($1::uuid[]) AND r.slots_used < r.capacity AND u.status = 'active'
          AND (r.paused_until IS NULL OR r.paused_until < now())`,
      [riderIds],
    ),
    // Skipped: riders who said no a moment ago, and those who had this order and gave it back or lost it.
    pool.query<{ order_id: string; rider_id: string; times: number; ran_out: number; skip: boolean }>(
      `SELECT order_id, rider_id, count(*)::int AS times, count(*) FILTER (WHERE status = 'EXPIRED')::int AS ran_out,
              bool_or(status = 'CANCELLED' OR (status = 'DECLINED' AND responded_at > now() - interval '1 minute')) AS skip
         FROM offers WHERE order_id = ANY($1::uuid[]) GROUP BY order_id, rider_id`,
      [orderIds],
    ),
  ]);
  const unanswered = new Map<string, number>();
  for (const a of asked.rows) unanswered.set(a.order_id, (unanswered.get(a.order_id) ?? 0) + a.ran_out);
  return {
    riders: new Map(riders.rows.map((r) => [r.id, r])),
    asked: new Map(asked.rows.map((a) => [pair(a.order_id, a.rider_id), a])),
    unanswered,
  };
}

const PATIENCE = 2; // offers of one order that may run out before we stop trying unknown riders

/**
 * The riders to ask, best first: those who don't ignore offers, then those asked about this order least often,
 * then the nearest. Once this food has waited for two riders who didn't answer, we go for safety: first the
 * riders who took an order today. So a crowd of silent phones next to the restaurant costs a minute, not ten.
 */
export function rank(orderId: string, near: NearbyRider[], { riders, asked, unanswered }: RiderStats): NearbyRider[] {
  const times = (r: NearbyRider) => asked.get(pair(orderId, r.id))?.times ?? 0;
  const hurry = (unanswered.get(orderId) ?? 0) >= PATIENCE;
  const unknown = (r: NearbyRider) => Number(hurry && !riders.get(r.id)!.proven);
  const ignored = (r: NearbyRider) => riders.get(r.id)!.ignored;
  return near
    .filter((r) => (riders.get(r.id)?.free ?? 0) > 0 && !asked.get(pair(orderId, r.id))?.skip)
    .sort((a, b) => unknown(a) - unknown(b) || ignored(a) - ignored(b) || times(a) - times(b) || a.distance - b.distance);
}

export async function offerToBest(orderId: string, candidates: NearbyRider[]): Promise<DispatchResult> {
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
