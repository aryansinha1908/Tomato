import { pool } from '../../infra/postgres.js';
import { ONLINE_MS, whereabouts } from '../locations/location.store.js';
import { secondsLeft } from '../orders/eta.js';
import { type ItemRow, loadItems, type OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { classifyDelay, type DelayReason } from './delay.js';

// Everything we may tell a customer about an order, worked out by code. The AI only words it.
// No names, addresses or positions: on Google's free tier, what we send may be used for training.

export type Facts = {
  status: OrderStatus;
  situation: string;
  has_rider: boolean;
  food_arrives_in: string | null;
  late_by: string | null; // null: not late
  why_late: string | null;
  refund_due: boolean;
  restaurant: string;
  items: string;
  timeline: string[];
};
export type KnownOrder = {
  id: string;
  promised_at: Date | null;
  etaSeconds: number | null;
  lateSeconds: number;
  reason: DelayReason;
  facts: Facts;
};

export function duration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const [n, unit] =
    minutes < 60 ? [minutes, 'minute'] : minutes < 48 * 60 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

const why: Record<DelayReason, string | null> = {
  NOT_LATE: null,
  RESTAURANT_SLOW: 'The restaurant needed longer than planned.',
  NO_RIDER_AVAILABLE: 'No free rider was close enough to the restaurant.',
  OFFERS_IGNORED: 'The riders we asked did not answer in time.',
  RIDER_SLOW: 'The rider needed longer than planned.',
  RIDER_OFFLINE: 'We lost contact with the rider.',
};

function listItems(items: ItemRow[]): string {
  const shown = items.slice(0, 3).map((i) => `${i.qty} × ${i.name}`).join(', ');
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}

type Row = OrderRow & {
  lat: number;
  lng: number;
  prep_minutes: number;
  restaurant: string;
  ignored: number;
  ignored_s: number;
};

function situation(o: Row, silentS: number): string {
  switch (o.status) {
    case 'PLACED':
      return 'We are waiting for the payment. After that, the restaurant starts.';
    case 'ACCEPTED':
      return 'The restaurant is preparing the food.';
    case 'READY': {
      if (o.rider_id) return `The food is ready and a rider is on the way to the restaurant.${lost(silentS)}`;
      const asked = o.ignored ? ` ${o.ignored} offer${o.ignored === 1 ? '' : 's'} to riders got no answer so far.` : '';
      return `The food is ready and we are looking for a rider.${asked}`;
    }
    case 'PICKED_UP':
      return `The rider has picked up the food and is on the way to you.${lost(silentS)}`;
    case 'DELIVERED':
      return 'The order was delivered.';
    case 'CANCELLED':
      return `The order was cancelled.${o.paid_at ? ' It was already paid, so a refund is due.' : ''}`;
  }
}
const lost = (silentS: number) =>
  silentS * 1000 > ONLINE_MS ? ` The last sign of the rider was ${duration(silentS)} ago, so the estimate may be off.` : '';

/** `where` is always one of the fixed texts below, never input. */
async function load(where: string, params: unknown[]): Promise<KnownOrder[]> {
  const { rows } = await pool.query<Row>(
    `SELECT o.*, r.lat, r.lng, r.prep_minutes, u.name AS restaurant, f.ignored, f.ignored_s
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       JOIN users u ON u.id = r.id
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS ignored,
                coalesce(extract(epoch FROM sum(expires_at - created_at)), 0)::float AS ignored_s
           FROM offers WHERE order_id = o.id AND status = 'EXPIRED') f
      WHERE ${where}`,
    params,
  );
  const now = Date.now();
  const riding = rows.filter((o) => o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP'));
  const [items, seen] = await Promise.all([
    loadItems(pool, rows.map((o) => o.id)),
    whereabouts(riding.map((o) => o.rider_id!)).catch(() => null), // Redis down: answer without positions
  ]);

  return rows.map((o) => {
    const rider = o.rider_id ? seen?.get(o.rider_id) : undefined;
    // Never heard from them: count from when they took the order. Redis down: we can't tell, so say nothing.
    const silentS = seen && riding.includes(o) ? (now - Math.max(rider?.at ?? 0, o.assigned_at?.getTime() ?? now)) / 1000 : 0;
    const journey = { ...o, pickup: { lat: o.lat, lng: o.lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } };
    const left = secondsLeft(journey, rider?.position ?? null, now);
    const expectedAt = o.delivered_at?.getTime() ?? (left === null ? null : now + left * 1000);
    const { lateS, reason } = classifyDelay(
      journey,
      { expectedAt, ignoredS: o.ignored_s, riderSilent: silentS * 1000 > ONLINE_MS },
      now,
    );
    const ago = (what: string, at: Date | null) => (at ? [`${what} ${duration((now - at.getTime()) / 1000)} ago`] : []);
    return {
      id: o.id,
      promised_at: o.promised_at,
      etaSeconds: left === null ? null : Math.round(left),
      lateSeconds: Math.round(lateS),
      reason,
      facts: {
        status: o.status,
        situation: situation(o, silentS),
        has_rider: o.rider_id !== null,
        food_arrives_in: left === null || o.status === 'PLACED' ? null : duration(left),
        late_by: reason === 'NOT_LATE' ? null : duration(lateS),
        why_late: why[reason],
        refund_due: o.status === 'CANCELLED' && o.paid_at !== null,
        restaurant: o.restaurant,
        items: listItems(items.get(o.id)!),
        timeline: [
          ...ago('placed', o.placed_at),
          ...ago('accepted', o.accepted_at),
          ...ago('food ready', o.ready_at),
          ...ago('rider found', o.assigned_at),
          ...ago('picked up', o.picked_up_at),
          ...ago('delivered', o.delivered_at),
          ...ago('cancelled', o.cancelled_at),
        ],
      },
    };
  });
}

/** One order of this customer. Someone else's order is simply not found. */
export const customerOrder = async (customerId: string, orderId: string) =>
  (await load('o.id = $1 AND o.customer_id = $2', [orderId, customerId]))[0];

/** The order a customer most likely means: the newest one still going on, or else the newest. */
export const currentOrder = async (customerId: string) =>
  (
    await load(
      `o.id = (SELECT id FROM orders WHERE customer_id = $1
                ORDER BY status IN ('DELIVERED', 'CANCELLED'), placed_at DESC LIMIT 1)`,
      [customerId],
    )
  )[0];

/** For ops: orders that are late or will be, and those that arrived late in the last 24 hours. The latest first. */
export async function lateOrders(): Promise<KnownOrder[]> {
  const orders = await load(
    `o.id IN (SELECT id FROM orders
               WHERE promised_at IS NOT NULL
                 AND (status IN ('ACCEPTED', 'READY', 'PICKED_UP')
                      OR (status = 'DELIVERED' AND delivered_at > promised_at AND delivered_at > now() - interval '24 hours'))
               ORDER BY status = 'DELIVERED', promised_at LIMIT 200)`,
    [],
  );
  return orders.filter((o) => o.reason !== 'NOT_LATE').sort((a, b) => b.lateSeconds - a.lateSeconds);
}
