import { redis } from '../../infra/redis.js';
import { metresBetween } from '../orders/eta.js';

// Rider positions live only in Redis: just the latest one matters, and it is replaced every 5 seconds.
const GEO = 'riders:geo'; // where the online riders are, to search by distance
const LAST = 'riders:last'; // the last position of each rider, also of those now offline

/** A rider who hasn't pinged for this long is offline and gets no offers. */
export const ONLINE_MS = 60_000;
// Long enough that going offline or staying silent doesn't help to jump: in a day, anybody can be anywhere.
const FORGET_MS = 24 * 60 * 60 * 1000;

type Point = { lat: number; lng: number };
export type Position = Point & {
  at: number; // in ms
  stop: Point & { since: number }; // where they are standing, and since when. While they move, it moves along
  spare: number; // how many metres their next position may still be off, see move()
  offline?: boolean; // they said so
};
export type NearbyRider = { id: string; distance: number };

export const isOnline = (p: Position | null | undefined): p is Position => !!p && !p.offline && p.at > Date.now() - ONLINE_MS;
export const riderChannel = (riderId: string) => `rider:${riderId}`;

/** One round trip. Pipelined commands report errors one by one, without throwing, so look at each. */
async function run(commands: ReturnType<typeof redis.pipeline>): Promise<void> {
  for (const [err] of (await commands.exec()) ?? []) if (err) throw err;
}

// ---------- saving ----------

const FASTEST_M_PER_S = 150 / 3.6; // 150 km/h
const GPS_NOISE_M = 300;
const STANDING_M = 100;

/**
 * The rider's next position, or null if nobody could have moved that far, as with a made-up one.
 * GPS may be off by 300 m, but that is one allowance for the whole way and not for every ping: otherwise
 * 60 pings in a row would be 18 km. It fills up again while they move slower than they could.
 */
export function move(last: Position | null, { lat, lng }: Point, now = Date.now(), check = true): Position | null {
  const stop = last && metresBetween(last.stop, { lat, lng }) < STANDING_M ? last.stop : { lat, lng, since: now };
  if (!last || !check) return { lat, lng, at: now, stop, spare: GPS_NOISE_M };
  const possible = last.spare + ((now - last.at) / 1000) * FASTEST_M_PER_S;
  const spare = Math.min(GPS_NOISE_M, possible - metresBetween(last, { lat, lng }));
  return spare < 0 ? null : { lat, lng, at: now, stop, spare };
}

/** False if the position is impossible. Test riders drive many times faster than real ones, so they aren't checked. */
export async function savePing(rider: string, lat: number, lng: number, { check = true } = {}): Promise<boolean> {
  const next = move(await lastPosition(rider), { lat, lng }, Date.now(), check);
  if (!next) return false;
  const text = JSON.stringify(next);
  await run(
    redis
      .pipeline()
      .geoadd(GEO, lng, lat, rider) // Redis wants longitude first
      .hset(LAST, rider, text)
      .publish(riderChannel(rider), text), // for live tracking
  );
  return true;
}

/** The rider stops work: no more offers from now on, instead of after a minute of silence. */
export async function goOffline(riderId: string): Promise<void> {
  const last = await lastPosition(riderId);
  if (last) await run(redis.pipeline().zrem(GEO, riderId).hset(LAST, riderId, JSON.stringify({ ...last, offline: true })));
}

// ---------- reading ----------

/** The last known positions, however old. Use isOnline() before trusting one. */
export async function whereabouts(riderIds: string[]): Promise<Map<string, Position>> {
  if (!riderIds.length) return new Map();
  const found = await redis.hmget(LAST, ...riderIds);
  return new Map(riderIds.flatMap((id, i) => (found[i] ? [[id, JSON.parse(found[i]) as Position]] : [])));
}

export const lastPosition = async (riderId: string) => (await whereabouts([riderId])).get(riderId) ?? null;

/** The riders heard from in the last 24 hours, the newest first. */
export async function recentlySeen(): Promise<(Position & { id: string })[]> {
  const all = await redis.hgetall(LAST);
  return Object.entries(all).map(([id, text]) => ({ id, ...(JSON.parse(text) as Position) })).sort((a, b) => b.at - a.at);
}

/**
 * Finds the online riders near each of these places, the nearest first. It is one search in Redis, however
 * many places there are: a circle around all of them. The exact distances are worked out here.
 */
export async function nearby(places: Point[], km: number): Promise<(place: Point, km: number) => NearbyRider[]> {
  const middle = (axis: 'lat' | 'lng') => (Math.min(...places.map((p) => p[axis])) + Math.max(...places.map((p) => p[axis]))) / 2;
  const centre = { lat: middle('lat'), lng: middle('lng') };
  const farthest = Math.max(...places.map((p) => metresBetween(centre, p)));
  // 1% more, because Redis thinks that the Earth is a little smaller than we do.
  const ids = (await redis.geosearch(GEO, 'FROMLONLAT', centre.lng, centre.lat, 'BYRADIUS', (km + farthest / 1000) * 1.01, 'km')) as string[];
  // Checked on every search, so a silent rider is never offered an order, even if cleanup is late.
  const online = [...(await whereabouts(ids))].filter(([, position]) => isOnline(position));
  return (place, within) =>
    online
      .map(([id, position]) => ({ id, distance: Math.round(metresBetween(place, position)) }))
      .filter((r) => r.distance <= within * 1000)
      .sort((a, b) => a.distance - b.distance);
}

/**
 * Housekeeping, once a minute: drops silent riders from the search, so that it stays fast. If one of them pings
 * at this very moment, the search finds them again after their next ping, 5 seconds later.
 */
export async function forgetSilentRiders(now = Date.now()): Promise<void> {
  const riders = await recentlySeen();
  const silent = riders.filter((r) => r.offline || r.at <= now - ONLINE_MS).map((r) => r.id);
  const longGone = riders.filter((r) => r.at < now - FORGET_MS).map((r) => r.id);
  if (silent.length) await redis.zrem(GEO, ...silent);
  if (longGone.length) await redis.hdel(LAST, ...longGone);
}
