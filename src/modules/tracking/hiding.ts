import { createHmac } from 'node:crypto';
import { config } from '../../config/index.js';
import { pool } from '../../infra/postgres.js';
import { metresBetween } from '../orders/eta.js';

// One rider carries food for several customers, and none of them may find out where the others live. So the
// rider disappears near another customer's home, for the live view and for the estimates made from it.

type Point = { lat: number; lng: number };
type Home = Point & { zone: Point };

const ZONE_M = 400;
const SHIFT_M = 150;
const AT_THE_DOOR_M = 100;
const NEXT_DOOR_M = 50;

/**
 * The middle of the hidden zone. It isn't the home itself: whoever sees where the rider disappears and comes
 * back can work out the middle of the circle. So it is moved, by a distance and in a direction only we know.
 */
function zoneOf(orderId: string, home: Point): Point {
  const secret = createHmac('sha256', config.JWT_SECRET).update(`zone ${orderId}`).digest();
  const angle = (secret.readUInt16BE(0) / 65_536) * 2 * Math.PI;
  const degrees = ((secret.readUInt16BE(2) / 65_536) * SHIFT_M) / 111_320;
  return {
    lat: home.lat + degrees * Math.cos(angle),
    lng: home.lng + (degrees * Math.sin(angle)) / Math.cos((home.lat * Math.PI) / 180),
  };
}

/** Where else this rider delivers now, or just did. A customer who looks (`viewer`) has no secrets from themselves. */
export async function otherHomes(order: { id: string; rider_id: string | null }, viewer: string | null): Promise<Home[]> {
  if (!order.rider_id) return [];
  const { rows } = await pool.query<Point & { id: string }>(
    `SELECT id, drop_lat AS lat, drop_lng AS lng FROM orders
      WHERE rider_id = $1 AND id <> $2 AND ($3::uuid IS NULL OR customer_id <> $3)
        AND (status IN ('READY', 'PICKED_UP') OR (status = 'DELIVERED' AND delivered_at > now() - interval '10 minutes'))`,
    [order.rider_id, order.id, viewer],
  );
  return rows.map(({ id, ...home }) => ({ ...home, zone: zoneOf(id, home) }));
}

/**
 * `own`: where the viewer expects the rider anyway. At their own door they see them, unless the other home is
 * closer. A home next door to it, or at the restaurant, isn't hidden: seeing the rider there tells nothing new.
 */
export function isNearOtherHome(rider: Point, homes: Home[], own: Point[]): boolean {
  const toOwn = Math.min(...own.map((place) => metresBetween(rider, place)));
  return homes.some(
    (home) =>
      metresBetween(rider, home.zone) < ZONE_M &&
      !(toOwn < AT_THE_DOOR_M && toOwn < metresBetween(rider, home)) &&
      !own.some((place) => metresBetween(place, home) < NEXT_DOOR_M),
  );
}
