import { redis } from '../../infra/redis.js';
import { metresBetween } from '../orders/eta.js';

// Rider positions live only in Redis: just the latest one matters, and it is replaced every 5 seconds.
const GEO = 'riders:geo'; // where each rider is
const SEEN = 'riders:seen'; // when each rider last pinged, in ms

/** A rider who hasn't pinged for this long is offline and gets no offers. */
export const ONLINE_MS = 60_000;
const FORGET_MS = 24 * 60 * 60 * 1000;

export type NearbyRider = { id: string; distance: number };
export type Position = { lat: number; lng: number; at: number };

export const riderChannel = (riderId: string) => `rider:${riderId}`;

/** One round trip. Pipelined commands report errors one by one, without throwing, so look at each. */
async function run(commands: ReturnType<typeof redis.pipeline>): Promise<void> {
  for (const [err] of (await commands.exec()) ?? []) if (err) throw err;
}

export async function savePing(riderId: string, lat: number, lng: number): Promise<void> {
  const now = Date.now();
  await run(
    redis
      .pipeline()
      .geoadd(GEO, lng, lat, riderId) // Redis wants longitude first
      .zadd(SEEN, now, riderId)
      .publish(riderChannel(riderId), JSON.stringify({ lat, lng, at: now } satisfies Position)), // for live tracking
  );
}

/** The rider stops work: no more offers from now on, instead of after a minute of silence. */
export async function goOffline(riderId: string): Promise<void> {
  await run(redis.pipeline().zrem(GEO, riderId).zadd(SEEN, Date.now() - ONLINE_MS, riderId));
}

const FASTEST_M_PER_S = 150 / 3.6; // 150 km/h
const GPS_NOISE_M = 300;

/** False if nobody could have moved that far since the last ping, as with a made-up position. */
export function canHaveMoved(from: Position, to: { lat: number; lng: number }, now = Date.now()): boolean {
  return metresBetween(from, to) <= GPS_NOISE_M + ((now - from.at) / 1000) * FASTEST_M_PER_S;
}

/** Online riders within `km`, nearest first. Distances are in metres. */
export async function nearby(lat: number, lng: number, km: number): Promise<NearbyRider[]> {
  const hits = (await redis.geosearch(
    GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', km, 'km', 'ASC', 'COUNT', 1000, 'WITHDIST',
  )) as [id: string, km: string][];
  if (!hits.length) return [];
  // Checked on every search, so a silent rider is never offered an order, even if cleanup is late.
  const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
  const cutoff = Date.now() - ONLINE_MS;
  return hits
    .filter((_, i) => Number(seen[i] ?? 0) > cutoff)
    .map(([id, distance]) => ({ id, distance: Math.round(Number(distance) * 1000) }));
}

/** When each rider last pinged, and where. The position is null if that was too long ago. */
export async function whereabouts(riderIds: string[]): Promise<Map<string, { at: number; position: Position | null }>> {
  if (!riderIds.length) return new Map();
  const [places, seen] = await Promise.all([redis.geopos(GEO, ...riderIds), redis.zmscore(SEEN, ...riderIds)]);
  return new Map(
    riderIds.flatMap((id, i) => {
      if (!seen[i]) return [];
      const [at, place] = [Number(seen[i]), places[i]];
      return [[id, { at, position: place ? { lat: Number(place[1]), lng: Number(place[0]), at } : null }]];
    }),
  );
}

export const lastPosition = async (riderId: string) => (await whereabouts([riderId])).get(riderId)?.position ?? null;

/** The riders heard from most recently, newest first, including those now offline. */
export async function recentlySeen(limit: number): Promise<{ id: string; seenAt: number }[]> {
  const flat = await redis.zrevrange(SEEN, 0, limit - 1, 'WITHSCORES'); // [id, time, id, time, ...]
  return Array.from({ length: flat.length / 2 }, (_, i) => ({ id: flat[2 * i]!, seenAt: Number(flat[2 * i + 1]) }));
}

/**
 * Housekeeping, once a minute: drops the positions of silent riders so searches stay fast.
 * MULTI runs all of it as one step, so a ping can't land in the middle and be thrown away.
 */
export async function forgetSilentRiders(now = Date.now()): Promise<void> {
  const silent = 'riders:silent';
  await run(
    redis
      .multi()
      .zrangestore(silent, SEEN, '-inf', now - ONLINE_MS, 'BYSCORE')
      .zdiffstore(GEO, 2, GEO, silent) // a GEO key is a sorted set underneath
      .del(silent)
      .zremrangebyscore(SEEN, '-inf', now - FORGET_MS), // ops can still see when they were last here
  );
}
