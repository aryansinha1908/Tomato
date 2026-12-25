import { pool } from '../../infra/postgres.js';
import { withoutContacts } from '../../shared/text.js';
import { ONLINE_MS, whereabouts } from '../locations/location.store.js';
import { secondsLeft } from '../orders/eta.js';
import { type ItemRow, loadItems, type OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { classifyDelay, type DelayReason } from './delay.js';

// Everything we may tell a customer about an order, worked out by code. answer.ts makes sentences of it.
// No names of people, addresses or positions: on Google's free tier, what we send may be used for training.

export type Facts = {
  status: OrderStatus;
  situation: string;
  food_arrives_in: string | null;
  late_by: string | null; // null: not late
  just_about: boolean; // later than promised, but by less than 2 minutes, which we don't call late
  why_late: string | null;
  refund_due: boolean;
  refunded: boolean;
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
  const shown = items.slice(0, 3).map((i) => `${i.qty} × ${withoutContacts(i.name)}`).join(', ');
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}

type Row = OrderRow & {
  lat: number;
  lng: number;
  prep_minutes: number;
  restaurant: string;
  ignored: number;
  ignored_s: number;
  start_m: number;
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
      return `The order was cancelled.${o.cancel_reason ? ` The reason given: "${withoutContacts(o.cancel_reason)}".` : ''}${
        o.refund_owed ? ' It was already paid, so a refund is due.' : ''
      }`;
  }
}
const lost = (silentS: number) =>
  silentS * 1000 > ONLINE_MS ? ` The last sign of the rider was ${duration(silentS)} ago, so the estimate may be off.` : '';

/** `where` is always one of the fixed texts below, never input. */
async function load(where: string, params: unknown[]): Promise<KnownOrder[]> {
  const { rows } = await pool.query<Row>(
    `SELECT o.*, r.lat, r.lng, r.prep_minutes, u.name AS restaurant, f.ignored, f.ignored_s, f.start_m
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       JOIN users u ON u.id = r.id
       CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS ignored,
                coalesce(extract(epoch FROM sum(expires_at - created_at) FILTER (WHERE status = 'EXPIRED')), 0)::float AS ignored_s,
                coalesce(max(distance_m) FILTER (WHERE status = 'ACCEPTED'), 0) AS start_m
           FROM offers WHERE order_id = o.id) f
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
    const online = silentS * 1000 <= ONLINE_MS;
    const left = secondsLeft(journey, online ? (rider?.position ?? null) : null, now);
    const expectedAt = o.delivered_at?.getTime() ?? (left === null ? null : now + left * 1000);
    const { lateS, reason } = classifyDelay(
      journey,
      { expectedAt, ignoredS: o.ignored_s, riderSilent: !online, riderStartM: o.start_m },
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
        food_arrives_in: left === null || o.status === 'PLACED' ? null : duration(left),
        late_by: reason === 'NOT_LATE' ? null : duration(lateS),
        just_about: reason === 'NOT_LATE' && lateS > 0,
        why_late: why[reason],
        refund_due: o.refund_owed > 0,
        refunded: o.refunded > 0,
        restaurant: withoutContacts(o.restaurant),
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

/** The order a customer most likely means: the newest one that is being made or brought, or else the newest. */
export const currentOrder = async (customerId: string) =>
  (
    await load(
      `o.id = (SELECT id FROM orders WHERE customer_id = $1
                ORDER BY status IN ('ACCEPTED', 'READY', 'PICKED_UP') DESC, placed_at DESC LIMIT 1)`,
      [customerId],
    )
  )[0];

const MOST_LATE = 300;

/**
 * For ops: orders that are late or will be, and those that arrived late in the last 24 hours. The latest first.
 * `truncated` says that there were too many to look at, so that a short list never looks like the whole truth.
 */
export async function lateOrders(): Promise<{ orders: KnownOrder[]; truncated: boolean }> {
  // Two lists, so that many unfinished orders can't push out the ones that arrived late.
  const [unfinished, arrived] = await Promise.all([
    load(
      `o.id IN (SELECT id FROM orders WHERE status IN ('ACCEPTED', 'READY', 'PICKED_UP') AND promised_at IS NOT NULL
                 ORDER BY promised_at LIMIT ${MOST_LATE})`,
      [],
    ),
    load(
      `o.id IN (SELECT id FROM orders WHERE status = 'DELIVERED' AND delivered_at > now() - interval '24 hours'
                   AND delivered_at > promised_at + interval '2 minutes'
                 ORDER BY delivered_at - promised_at DESC LIMIT ${MOST_LATE})`,
      [],
    ),
  ]);
  const orders = [...unfinished, ...arrived].filter((o) => o.reason !== 'NOT_LATE').sort((a, b) => b.lateSeconds - a.lateSeconds);
  return { orders, truncated: unfinished.length === MOST_LATE || arrived.length === MOST_LATE };
}
