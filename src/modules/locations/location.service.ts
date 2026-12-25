import { pool } from '../../infra/postgres.js';
import type { RiderStatus } from './location.schema.js';
import { ONLINE_MS, recentlySeen, whereabouts } from './location.store.js';

/** For ops: the 100 riders heard from most recently. Presence from Redis, the rest from Postgres. */
export async function listRiders(): Promise<RiderStatus[]> {
  const seen = await recentlySeen(100);
  const { rows } = await pool.query<{ id: string; name: string; capacity: number; slots_used: number }>(
    `SELECT r.id, u.name, r.capacity, r.slots_used
       FROM riders r JOIN users u ON u.id = r.id WHERE r.id = ANY($1::uuid[])`,
    [seen.map((s) => s.id)],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const places = await whereabouts(seen.map((s) => s.id));
  return seen.flatMap(({ id, seenAt }) => {
    const rider = byId.get(id);
    if (!rider) return [];
    const place = places.get(id)?.position;
    return [{
      ...rider,
      online: seenAt > Date.now() - ONLINE_MS,
      last_seen: new Date(seenAt).toISOString(),
      location: place ? { lat: place.lat, lng: place.lng } : null,
    }];
  });
}
