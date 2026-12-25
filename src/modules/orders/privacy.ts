import type { Db } from './order.queries.js';

type Point = { lat: number; lng: number };

/** The neighbourhood, not the door: two decimals are about 1 km. */
export const area = ({ lat, lng }: Point): Point => ({ lat: Number(lat.toFixed(2)), lng: Number(lng.toFixed(2)) });

/**
 * Keeps only the area of finished orders' addresses, and removes what the customer wrote.
 * `where` is always a fixed text from our own code, never input.
 */
export async function forgetAddresses(db: Db, where: string, params: unknown[] = []): Promise<void> {
  await db.query(
    `WITH old AS (
       UPDATE orders SET drop_lat = round(drop_lat::numeric, 2), drop_lng = round(drop_lng::numeric, 2),
              notes = NULL, drop_is_exact = false
        WHERE drop_is_exact AND status IN ('DELIVERED', 'CANCELLED') AND ${where} RETURNING id)
     UPDATE order_events e SET data = '{}' FROM old
      WHERE e.order_id = old.id AND e.type IN ('SUPPORT_ANSWERED', 'CUSTOMER_REPORT')`,
    params,
  );
}

/** Part of the hourly housekeeping. */
export const forgetOldAddresses = (db: Db) => forgetAddresses(db, "placed_at < now() - interval '30 days'");
