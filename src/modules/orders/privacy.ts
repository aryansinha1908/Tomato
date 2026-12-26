import type { Db } from './order.queries.js';

type Point = { lat: number; lng: number };

/** The neighbourhood, not the door: two decimals are about 1 km. */
export const area = ({ lat, lng }: Point): Point => ({ lat: Number(lat.toFixed(2)), lng: Number(lng.toFixed(2)) });

// What people wrote: questions, reports and reasons. The index order_events_texts has the same condition.
const TEXTS = "data <> '{}' AND (type IN ('SUPPORT_ANSWERED', 'CUSTOMER_REPORT') OR data ? 'reason')";

/**
 * Keeps only the area of these orders' addresses, and removes everything that people wrote about them. The
 * promise goes too: together with the time of the order it would tell how far away the customer lives.
 * The conditions are always fixed texts from our own code, never input.
 */
async function forget(db: Db, which: { orders: string; events: string; problems: string }, params: unknown[] = []): Promise<void> {
  await db.query(
    `UPDATE orders SET drop_lat = round(drop_lat::numeric, 2), drop_lng = round(drop_lng::numeric, 2),
            promised_at = NULL, notes = NULL, address = NULL, cancel_reason = NULL, request_hash = '', drop_is_exact = false
      WHERE drop_is_exact AND ${which.orders}`,
    params,
  );
  await db.query(
    `UPDATE order_events SET data = CASE WHEN type IN ('SUPPORT_ANSWERED', 'CUSTOMER_REPORT') THEN '{}' ELSE data - 'reason' END
      WHERE ${TEXTS} AND ${which.events}`,
    params,
  );
  await db.query(
    `UPDATE problems SET data = '{}', note = NULL, reply = NULL
      WHERE order_id IS NOT NULL AND (data <> '{}' OR note IS NOT NULL OR reply IS NOT NULL) AND ${which.problems}`,
    params,
  );
}

const OLD = "now() - interval '30 days'";
/**
 * Part of the hourly housekeeping. Also orders that never ended: after 30 days, nobody delivers them any more.
 * Texts have an age of their own, because someone may ask about an old order.
 */
export const forgetOldAddresses = (db: Db) =>
  forget(db, { orders: `placed_at < ${OLD}`, events: `created_at < ${OLD}`, problems: `coalesce(resolved_at, created_at) < ${OLD}` });

/** When an account is deleted: all of it, however new. */
export function forgetCustomer(db: Db, customerId: string): Promise<void> {
  const theirs = 'order_id IN (SELECT id FROM orders WHERE customer_id = $1)';
  return forget(db, { orders: 'customer_id = $1', events: theirs, problems: theirs }, [customerId]);
}
