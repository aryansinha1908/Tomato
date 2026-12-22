import { pool } from '../../infra/postgres.js';
import { nearby, type NearbyRider } from '../locations/location.store.js';
import { closeOffer, offerToBest, radiusKm } from './dispatch.service.js';

// The safety net. It works only from what Postgres says, so it repairs anything lost when Redis
// or a worker died, and it retries orders that found no free rider.

const LONG_WAIT = "interval '15 minutes'";

/**
 * Runs every second. Orders waiting for over 15 minutes are included only with `longWaits`,
 * which the worker sets every 30 seconds: they are still retried, but can't slow down the rest.
 */
export async function sweep({ longWaits }: { longWaits: boolean }): Promise<void> {
  await closeOverdueOffers();
  if (longWaits) await reportLongWaits();
  await retryWaitingOrders(longWaits);
}

async function closeOverdueOffers() {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM offers
      WHERE status = 'PENDING' AND expires_at < clock_timestamp() - interval '1 second'
      ORDER BY expires_at LIMIT 200`,
  );
  for (const offer of rows) await closeOffer(offer.id);
}

/** Tells ops once per order. */
async function reportLongWaits() {
  await pool.query(
    `INSERT INTO order_events (order_id, type)
     SELECT o.id, 'NO_RIDER_AVAILABLE' FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at < now() - ${LONG_WAIT}
        AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.type = 'NO_RIDER_AVAILABLE')`,
  );
}

async function retryWaitingOrders(longWaits: boolean) {
  const { rows: waiting } = await pool.query<{ id: string; lat: number; lng: number; waited: number }>(
    `SELECT o.id, r.lat, r.lng, extract(epoch FROM now() - o.ready_at)::float AS waited
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at < now() - interval '1 second'
        AND ($1 OR o.ready_at > now() - ${LONG_WAIT})
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT 1000`,
    [longWaits],
  );
  if (!waiting.length) return;

  // Hundreds of orders can wait at a few restaurants. Search once per place, not once per order.
  const searches = new Map<string, NearbyRider[]>();
  const ridersNear = new Map<string, NearbyRider[]>();
  for (const { id, lat, lng, waited } of waiting) {
    const km = radiusKm(waited);
    const place = `${lat},${lng},${km}`;
    if (!searches.has(place)) searches.set(place, await nearby(lat, lng, km));
    ridersNear.set(id, searches.get(place)!);
  }

  // Free slots now. Only a hint, to skip orders with no chance: sendOffer checks again, with a lock.
  const ids = new Set([...searches.values()].flat().map((r) => r.id));
  const { rows } = await pool.query<{ id: string; free: number }>(
    'SELECT id, capacity - slots_used AS free FROM riders WHERE id = ANY($1::uuid[]) AND slots_used < capacity',
    [[...ids]],
  );
  const free = new Map(rows.map((r) => [r.id, r.free]));

  for (const [orderId, near] of ridersNear) {
    const candidates = near.filter((r) => (free.get(r.id) ?? 0) > 0);
    if (!candidates.length) continue;
    const sent = await offerToBest(orderId, candidates);
    if (sent.result === 'offered') free.set(sent.riderId, free.get(sent.riderId)! - 1);
  }
}
