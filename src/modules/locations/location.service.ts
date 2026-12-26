import { pool } from '../../infra/postgres.js';
import type { RiderStatus } from './location.schema.js';
import { isOnline, recentlySeen } from './location.store.js';

/** For ops: the 100 riders heard from most recently. Presence from Redis, the rest from Postgres. */
export async function listRiders(): Promise<RiderStatus[]> {
  const seen = (await recentlySeen()).slice(0, 100);
  const { rows } = await pool.query<Pick<RiderStatus, 'id' | 'name' | 'status' | 'capacity' | 'slots_used'>>(
    `SELECT r.id, u.name, u.status, r.capacity, r.slots_used
       FROM riders r JOIN users u ON u.id = r.id WHERE r.id = ANY($1::uuid[])`,
    [seen.map((s) => s.id)],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return seen.flatMap((position) => {
    const rider = byId.get(position.id);
    if (!rider) return [];
    const online = isOnline(position);
    return [{
      ...rider,
      online,
      last_seen: new Date(position.at).toISOString(),
      location: online ? { lat: position.lat, lng: position.lng } : null,
    }];
  });
}
