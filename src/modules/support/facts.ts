import { pool } from '../../infra/postgres.js';
import { quoted } from '../../shared/text.js';
import { isOnline, ONLINE_MS, whereabouts } from '../locations/location.store.js';
import { secondsLeft } from '../orders/eta.js';
import { type ItemRow, loadItems, type OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { isNearOtherHome, otherHomes } from '../tracking/hiding.js';
import type { Role } from '../auth/auth.schema.js';
import { classifyDelay, type DelayReason } from './delay.js';

// Everything we may tell a customer about an order, worked out by code. answer.ts makes sentences of it.
// They hold no addresses, positions or names of people, and nothing that a stranger wrote except the names of
// restaurants and dishes, in quotation marks. On Google's free tier, what we send may be used for training.

export type Facts = {
  status: OrderStatus;
  situation: string;
  food_arrives_in: string | null;
  late_by: string | null; // null: not late
  just_about: boolean; // later than promised, but by less than 2 minutes, which we don't call late
  why_late: string | null;
  refund_owed: number;
  refunded: number;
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
  FOOD_LOST: 'The food got lost on the way, so the restaurant had to make it again.',
  NO_RIDER_AVAILABLE: 'No free rider was close enough to the restaurant.',
  OFFERS_IGNORED: 'The riders we asked did not answer in time.',
  OFFERS_DECLINED: 'The riders we asked said no.',
  RIDER_GAVE_BACK: 'A rider took the order and then gave it back.',
  RIDER_SLOW: 'The rider needed longer than planned.',
  RIDER_OFFLINE: 'We lost contact with the rider.',
};

function listItems(items: ItemRow[]): string {
  const shown = items.slice(0, 3).map((i) => `${i.qty} × ${quoted(i.name)}`).join(', ');
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}

type Row = OrderRow & {
  restaurant: string;
  ignored: number;
  ignored_s: number;
  declined: number;
  start_m: number;
  given_back_s: number;
  payment_failed: boolean;
  cancelled_by: Role | null; // null: the system
};

const CANCELLED_BY = {
  customer: 'You cancelled the order.',
  restaurant: 'The restaurant cancelled the order.',
  admin: 'Our team cancelled the order.',
  rider: 'The order was cancelled.', // can't happen
};

function situation(o: Row, silentS: number): string {
  switch (o.status) {
    case 'PLACED':
      return o.payment_failed
        ? "Your last payment didn't work, so the order isn't paid yet. You can try to pay again. After that, the restaurant gets the order."
        : 'We are waiting for the payment. After that, the restaurant gets the order.';
    case 'ACCEPTED':
      // The kitchen only tells us when the food is ready, so don't claim that it is cooking.
      return o.remakes
        ? 'The food got lost on the way, so we asked the restaurant to make it again.'
        : 'The order is paid and the restaurant has it. We are waiting for the news that the food is ready.';
    case 'READY': {
      if (o.rider_id) return `The food is ready and a rider is on the way to the restaurant.${lost(silentS)}`;
      const asked = o.ignored ? ` ${o.ignored} offer${o.ignored === 1 ? '' : 's'} to riders got no answer so far.` : '';
      return `The food is ready and we are looking for a rider.${asked}`;
    }
    case 'PICKED_UP':
      return `The rider has picked up the food and is on the way to you.${lost(silentS)}`;
    case 'DELIVERED':
      return 'The rider marked the order as delivered.';
    case 'CANCELLED':
      // Only our own reasons are repeated here. What a person typed could be a trap in the middle of our answer.
      if (!o.cancelled_by) return `The order was cancelled automatically.${o.cancel_reason ? ` ${o.cancel_reason}.` : ''}`;
      return `${CANCELLED_BY[o.cancelled_by]}${o.cancel_reason && o.cancelled_by !== 'customer' ? ' The reason is shown on the order.' : ''}`;
  }
}
const lost = (silentS: number) =>
  silentS * 1000 > ONLINE_MS ? ` The last sign of the rider was ${duration(silentS)} ago, so the estimate may be off.` : '';

/** `where` is always one of the fixed texts below, never input. `hide`: don't use positions the customer may not see. */
async function load(where: string, params: unknown[], { hide }: { hide: boolean }): Promise<KnownOrder[]> {
  const { rows } = await pool.query<Row>(
    `SELECT o.*, u.name AS restaurant, f.ignored, f.ignored_s, f.declined, f.start_m, e.payment_failed, e.given_back_s, c.role AS cancelled_by
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS ignored,
                coalesce(extract(epoch FROM sum(expires_at - created_at) FILTER (WHERE status = 'EXPIRED')), 0)::float AS ignored_s,
                count(*) FILTER (WHERE status = 'DECLINED')::int AS declined,
                coalesce(max(distance_m) FILTER (WHERE status = 'ACCEPTED'), 0) AS start_m
           FROM offers WHERE order_id = o.id) f
       CROSS JOIN LATERAL (
         SELECT coalesce(bool_or(type = 'PAYMENT_FAILED'), false) AS payment_failed,
                -- From each time a rider took it to the time it was taken away again.
                coalesce(sum(extract(epoch FROM created_at - taken)) FILTER (WHERE type = 'RIDER_REMOVED'), 0)::float AS given_back_s
           FROM (SELECT type, created_at, max(created_at) FILTER (WHERE type = 'RIDER_ASSIGNED') OVER (ORDER BY id) AS taken
                   FROM order_events WHERE order_id = o.id AND type IN ('PAYMENT_FAILED', 'RIDER_ASSIGNED', 'RIDER_REMOVED')) h) e
       LEFT JOIN LATERAL (
         SELECT actor_id FROM order_events
          WHERE order_id = o.id AND type = 'STATUS_CHANGED' AND data->>'to' = 'CANCELLED' ORDER BY id DESC LIMIT 1) x ON true
       LEFT JOIN users c ON c.id = x.actor_id
      WHERE ${where}`,
    params,
  );
  const now = Date.now();
  const riding = rows.filter((o) => o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP'));
  const [items, seen] = await Promise.all([
    loadItems(pool, rows.map((o) => o.id)),
    whereabouts(riding.map((o) => o.rider_id!)).catch(() => null), // Redis down: answer without positions
  ]);
  const homes = new Map(hide ? await Promise.all(riding.map(async (o) => [o.id, await otherHomes(o, o.customer_id)] as const)) : []);

  return rows.map((o) => {
    const rider = o.rider_id ? seen?.get(o.rider_id) : undefined;
    // Never heard from them: count from when they took the order. Redis down: we can't tell, so say nothing.
    const silentS = seen && riding.includes(o) ? (now - Math.max(rider?.at ?? 0, o.assigned_at?.getTime() ?? now)) / 1000 : 0;
    const journey = { ...o, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } };
    const online = silentS * 1000 <= ONLINE_MS;
    const known = isOnline(rider) && !isNearOtherHome(rider, homes.get(o.id) ?? [], [journey.pickup, journey.drop]);
    const left = secondsLeft(journey, known ? rider : null, now);
    const expectedAt = (o.delivered_at ?? o.cancelled_at)?.getTime() ?? (left === null ? null : now + left * 1000);
    const observed = {
      expectedAt,
      ignoredS: o.ignored_s,
      declinedS: o.declined * 60, // after a no, dispatch leaves a rider alone for a minute
      givenBackS: o.given_back_s,
      foodLost: o.remakes > 0,
      riderSilent: !online,
      riderStartM: o.start_m,
    };
    const { lateS, reason } = classifyDelay(journey, observed, o.cancelled_at?.getTime() ?? now);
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
        refund_owed: o.refund_owed,
        refunded: o.refunded,
        restaurant: quoted(o.restaurant),
        items: listItems(items.get(o.id)!),
        timeline: [
          ...ago('placed', o.placed_at),
          ...ago(o.remakes ? 'sent to the restaurant again' : 'paid and accepted', o.accepted_at),
          ...ago('food ready', o.ready_at),
          ...ago('rider found', o.assigned_at),
          ...ago('picked up', o.picked_up_at),
          ...ago('marked as delivered', o.delivered_at),
          ...ago('cancelled', o.cancelled_at),
        ],
      },
    };
  });
}

/** One order of this customer. Someone else's order is simply not found. */
export const customerOrder = async (customerId: string, orderId: string) =>
  (await load('o.id = $1 AND o.customer_id = $2', [orderId, customerId], { hide: true }))[0];

/** The order a customer most likely means: the newest one that is being made or brought, or else the newest. */
export const currentOrder = async (customerId: string) =>
  (
    await load(
      `o.id = (SELECT id FROM orders WHERE customer_id = $1
                ORDER BY status IN ('ACCEPTED', 'READY', 'PICKED_UP') DESC, placed_at DESC LIMIT 1)`,
      [customerId],
      { hide: true },
    )
  )[0];

const MOST_LATE = 300;

/**
 * For ops: orders that are late or will be, and those of the last 24 hours that arrived late, or were cancelled
 * after the time we promised. The latest first.
 * `truncated` says that there were too many to look at, so that a short list never looks like the whole truth.
 */
export async function lateOrders(): Promise<{ orders: KnownOrder[]; truncated: boolean }> {
  const over = (status: OrderStatus, at: string) =>
    `o.id IN (SELECT id FROM orders WHERE status = '${status}' AND ${at} > now() - interval '24 hours'
                 AND ${at} > promised_at + interval '2 minutes'
               ORDER BY ${at} - promised_at DESC LIMIT ${MOST_LATE})`;
  // Three lists, so that many unfinished orders can't push out the ones that are over.
  const lists = await Promise.all(
    [
      `o.id IN (SELECT id FROM orders WHERE status IN ('ACCEPTED', 'READY', 'PICKED_UP') AND promised_at IS NOT NULL
                 ORDER BY promised_at LIMIT ${MOST_LATE})`,
      over('DELIVERED', 'delivered_at'),
      over('CANCELLED', 'cancelled_at'),
    ].map((where) => load(where, [], { hide: false })),
  );
  const orders = lists.flat().filter((o) => o.reason !== 'NOT_LATE').sort((a, b) => b.lateSeconds - a.lateSeconds);
  return { orders, truncated: lists.some((list) => list.length === MOST_LATE) };
}
