import { pool } from '../../infra/postgres.js';
import { subscribe } from '../../infra/pubsub.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/token.js';
import { lastPosition, ONLINE_MS, type Position, riderChannel } from '../locations/location.store.js';
import { metresBetween, secondsLeft, type Trip } from '../orders/eta.js';
import type { OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { isParty } from '../orders/transitions.js';
import { orderChannel } from './tracking.channel.js';
import type { TrackEvent } from './tracking.schema.js';

// Postgres decides, Redis suggests: a Redis message only wakes the stream up. What it sends comes
// from order_events, the order's history. So nothing is skipped, repeated or out of order.

export type TrackedOrder = Trip & { id: string; rider_id: string | null; lastEvent: string; viewer: AuthUser };

export const isOver = (order: { status: OrderStatus }) =>
  order.status === 'DELIVERED' || order.status === 'CANCELLED';

/** The order now, and the last history entry it includes. One query, so the two always match. */
export async function loadTracked(user: AuthUser, orderId: string): Promise<TrackedOrder> {
  type Row = OrderRow & { lat: number; lng: number; prep_minutes: number; last_event: string };
  const { rows } = await pool.query<Row>(
    `SELECT o.*, r.lat, r.lng, r.prep_minutes,
            (SELECT coalesce(max(id), 0) FROM order_events WHERE order_id = o.id) AS last_event
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (!isParty(row, user)) throw new ApiError(403, 'FORBIDDEN', 'This is not your order');
  return {
    id: row.id,
    status: row.status,
    rider_id: row.rider_id,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    prep_minutes: row.prep_minutes,
    pickup: { lat: row.lat, lng: row.lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    lastEvent: row.last_event,
    viewer: user,
  };
}

type HistoryRow =
  | { id: string; type: 'STATUS_CHANGED'; data: { to: OrderStatus }; created_at: Date }
  | { id: string; type: 'RIDER_ASSIGNED'; data: { rider_id: string }; created_at: Date }
  | { id: string; type: 'RIDER_REMOVED'; data: object; created_at: Date };

async function historyAfter(orderId: string, lastEvent: string): Promise<HistoryRow[]> {
  const { rows } = await pool.query<HistoryRow>(
    `SELECT id, type, data, created_at FROM order_events
      WHERE order_id = $1 AND id > $2 AND type IN ('STATUS_CHANGED', 'RIDER_ASSIGNED', 'RIDER_REMOVED') ORDER BY id`,
    [orderId, lastEvent],
  );
  return rows;
}

/** The order after this entry. */
function apply(order: TrackedOrder, entry: HistoryRow): void {
  if (entry.type === 'STATUS_CHANGED') {
    order.status = entry.data.to;
    if (order.status === 'ACCEPTED') order.accepted_at = entry.created_at;
    if (order.status === 'READY') order.ready_at = entry.created_at;
    if (order.status === 'PICKED_UP') order.picked_up_at = entry.created_at;
  } else if (entry.type === 'RIDER_ASSIGNED') {
    Object.assign(order, { rider_id: entry.data.rider_id, assigned_at: entry.created_at });
  } else {
    Object.assign(order, { status: 'READY', rider_id: null, assigned_at: null, picked_up_at: null });
  }
}

const HOME_M = 300;
const CHECK_HOMES_MS = 10_000;

/**
 * Where else this rider delivers now, or just did. One rider carries food for several customers, and none
 * of them should see where the others live. Homes next to the viewer's own or to the restaurant don't count.
 */
async function otherHomes(order: TrackedOrder): Promise<{ lat: number; lng: number }[]> {
  const { rows } = await pool.query<{ lat: number; lng: number }>(
    `SELECT drop_lat AS lat, drop_lng AS lng FROM orders
      WHERE rider_id = $1 AND id <> $2
        AND (status IN ('READY', 'PICKED_UP') OR (status = 'DELIVERED' AND delivered_at > now() - interval '10 minutes'))`,
    [order.rider_id, order.id],
  );
  return rows.filter((home) => metresBetween(home, order.drop) > HOME_M && metresBetween(home, order.pickup) > HOME_M);
}

/** Lets a loop sleep until something happens. A ring while it is busy isn't lost: the next wait ends at once. */
function makeBell() {
  let rung = false;
  let wake = () => {};
  return {
    ring() {
      rung = true;
      wake();
    },
    async wait(ms: number) {
      if (!rung) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          wake = () => (clearTimeout(timer), resolve());
        });
      }
      rung = false;
    },
  };
}

type Output = { send: (event: TrackEvent, id?: string) => void; heartbeat: () => void };

/** Sends the order's state, then every change, until it is over or `stop` fires. */
export async function track(order: TrackedOrder, out: Output, stop: AbortSignal, heartbeatMs: number) {
  const bell = makeBell();
  stop.addEventListener('abort', bell.ring);
  const live = { changed: false, moved: false, position: null as Position | null };
  const homes = { checkedAt: 0, list: [] as { lat: number; lng: number }[] };
  let unfollow = () => {};
  let stopListening = () => {};
  let etaAt: number | null = null;
  let toldOnline = false;

  const isOnline = () => live.position !== null && live.position.at > Date.now() - ONLINE_MS;
  const estimate = () => {
    // Where a rider was minutes ago says nothing about now. Then only the plan and the clock count.
    const seconds = secondsLeft(order, isOnline() ? live.position : null);
    return seconds === null ? null : Date.now() + seconds * 1000;
  };
  /** Not everyone may see where the rider is, all of the time. */
  const isHidden = async () => {
    const { position } = live;
    if (!position || order.viewer.role === 'admin' || order.viewer.role === 'rider') return false;
    if (order.viewer.role === 'restaurant') return order.status !== 'READY'; // only the way to the restaurant
    if (Date.now() - homes.checkedAt > CHECK_HOMES_MS) {
      homes.list = await otherHomes(order);
      homes.checkedAt = Date.now();
    }
    return homes.list.some((home) => metresBetween(home, position) < HOME_M);
  };
  const tell = async (type: TrackEvent['type'], eventId?: string) => {
    const location = (await isHidden()) ? null : live.position;
    toldOnline = isOnline();
    const event: TrackEvent = {
      type,
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      rider_online: toldOnline,
      location: location && { ...location, at: new Date(location.at).toISOString() },
      eta_seconds: etaAt === null ? null : Math.max(0, Math.round((etaAt - Date.now()) / 1000)),
      eta_at: etaAt === null ? null : new Date(etaAt).toISOString(),
    };
    out.send(event, eventId);
  };
  /** Only tells about an ETA that moved by a minute or more. Smaller steps are noise. */
  const tellEta = async () => {
    const now = estimate();
    if (!now || !etaAt || Math.abs(now - etaAt) < 60_000) return;
    etaAt = now;
    await tell('eta');
  };
  const follow = async () => {
    unfollow();
    unfollow = () => {};
    live.position = null;
    homes.checkedAt = 0;
    if (!order.rider_id) return;
    unfollow = subscribe(riderChannel(order.rider_id), (message) => {
      live.position = JSON.parse(message) as Position;
      live.moved = true;
      bell.ring();
    });
    const last = await lastPosition(order.rider_id).catch(() => null); // Redis down: go on without a position
    live.position ??= last;
  };

  try {
    await follow();
    etaAt = estimate();
    await tell('snapshot', order.lastEvent);
    if (isOver(order)) return;

    const look = () => {
      live.changed = true;
      bell.ring();
    };
    // Also look once when it becomes active: something may have changed since the snapshot.
    stopListening = subscribe(orderChannel(order.id), look, look);

    for (let nextBeat = Date.now() + heartbeatMs; ; ) {
      await bell.wait(nextBeat - Date.now());
      if (stop.aborted) return;
      const beat = Date.now() >= nextBeat;

      if (live.changed || beat) {
        live.changed = false;
        for (const entry of await historyAfter(order.id, order.lastEvent)) {
          order.lastEvent = entry.id;
          apply(order, entry);
          if (entry.type !== 'STATUS_CHANGED') await follow();
          etaAt = estimate();
          await tell(entry.type === 'RIDER_ASSIGNED' ? 'assigned' : 'status', entry.id);
          if (isOver(order)) return; // customers can't keep watching the rider
          if (entry.type === 'RIDER_REMOVED' && order.viewer.role === 'rider') return; // not their order any more
        }
      }

      if (live.moved) {
        live.moved = false; // several pings while we were busy: only the latest matters
        if (await isHidden()) await tellEta();
        else {
          etaAt = estimate();
          await tell('location');
        }
      } else if (beat && toldOnline && !isOnline()) {
        await tell('rider_offline'); // keeps the last ETA for now: the rider may only be in a tunnel
      } else if (beat && (!order.rider_id || isOnline() || (etaAt !== null && etaAt <= Date.now()))) {
        // Time passes without news, such as a slow kitchen or a silent rider: the ETA has to move back.
        await tellEta();
      }
      if (beat) {
        out.heartbeat();
        nextBeat = Date.now() + heartbeatMs;
      }
    }
  } finally {
    stop.removeEventListener('abort', bell.ring);
    unfollow();
    stopListening();
  }
}
