import { pool } from '../../infra/postgres.js';
import { subscribe } from '../../infra/pubsub.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/token.js';
import { isOnline, lastPosition, type Position, riderChannel } from '../locations/location.store.js';
import { rideS, secondsLeft, type Trip } from '../orders/eta.js';
import type { OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { isParty } from '../orders/transitions.js';
import { isNearOtherHome, otherHomes } from './hiding.js';
import { orderChannel } from './tracking.channel.js';
import type { TrackEvent } from './tracking.schema.js';

// Postgres decides, Redis suggests: a Redis message only wakes the stream up. What it sends comes
// from order_events, the order's history. So nothing is skipped, repeated or out of order.

export type TrackedOrder = Trip & { id: string; rider_id: string | null; lastEvent: string; viewer: AuthUser };

export const isOver = (order: { status: OrderStatus }) =>
  order.status === 'DELIVERED' || order.status === 'CANCELLED';

/** The order now, and the last history entry it includes. One query, so the two always match. */
export async function loadTracked(user: AuthUser, orderId: string): Promise<TrackedOrder> {
  const { rows } = await pool.query<OrderRow & { last_event: string }>(
    `SELECT o.*, (SELECT coalesce(max(id), 0) FROM order_events WHERE order_id = o.id) AS last_event
       FROM orders o WHERE o.id = $1`,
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
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    lastEvent: row.last_event,
    viewer: user,
  };
}

type HistoryRow =
  | { id: string; type: 'STATUS_CHANGED'; data: { to: OrderStatus }; created_at: Date }
  | { id: string; type: 'RIDER_ASSIGNED'; data: { rider_id: string }; created_at: Date }
  | { id: string; type: 'RIDER_REMOVED'; data: { to?: OrderStatus }; created_at: Date };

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
    Object.assign(order, { status: entry.data.to ?? 'READY', rider_id: null, assigned_at: null, picked_up_at: null });
    if (order.status === 'ACCEPTED') Object.assign(order, { accepted_at: entry.created_at, ready_at: null }); // cooked again
  }
}

const CHECK_HOMES_MS = 10_000;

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

type Output = { send: (event: TrackEvent, id?: string) => void; heartbeat: () => Promise<void> };

/** Sends the order's state, then every change, until it is over or `stop` fires. */
export async function track(order: TrackedOrder, out: Output, stop: AbortSignal, heartbeatMs: number) {
  const bell = makeBell();
  stop.addEventListener('abort', bell.ring);
  const live = { changed: false, moved: false, newest: null as Position | null };
  const homes = { checkedAt: 0, list: [] as Awaited<ReturnType<typeof otherHomes>> };
  let unfollow = () => {};
  let stopListening = () => {};
  // The position we work with, and whether the viewer may see it. A newer one may already wait in live.newest,
  // but that one hasn't been checked yet.
  let position: Position | null = null;
  let hidden = false;
  let etaAt: number | null = null;
  let toldOnline = false;
  let toldHidden = false;

  /** Not everyone may see where the rider is, all of the time. Call this before estimate() and tell(). */
  const locate = async () => {
    const newest = live.newest;
    if (Date.now() - homes.checkedAt > CHECK_HOMES_MS && order.viewer.role !== 'admin' && order.viewer.role !== 'rider') {
      homes.list = await otherHomes(order, order.viewer.role === 'customer' ? order.viewer.id : null);
      homes.checkedAt = Date.now();
    }
    position = newest;
    if (!position || order.viewer.role === 'admin' || order.viewer.role === 'rider') hidden = false;
    else if (order.viewer.role === 'customer') hidden = isNearOtherHome(position, homes.list, [order.pickup, order.drop]);
    else hidden = order.status !== 'READY' || isNearOtherHome(position, homes.list, [order.pickup]); // only the way to the restaurant
  };
  const estimate = () => {
    // Where a rider was minutes ago says nothing about now. Then only the plan and the clock count.
    const rider = !hidden && isOnline(position) ? position : null;
    // The restaurant learns when the rider reaches it. The rest of the way would tell how far away the customer lives.
    if (order.viewer.role === 'restaurant') return rider ? Date.now() + rideS(rider, order.pickup) * 1000 : null;
    // While the rider is hidden, the estimate stays as it is: following them would give away where they are.
    if (hidden && etaAt !== null && etaAt > Date.now()) return etaAt;
    const seconds = secondsLeft(order, rider);
    return seconds === null ? null : Date.now() + seconds * 1000;
  };
  const tell = (type: TrackEvent['type'], eventId?: string) => {
    toldOnline = isOnline(position);
    toldHidden = hidden;
    const event: TrackEvent = {
      type,
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      rider_online: toldOnline,
      location: hidden || !position ? null : { lat: position.lat, lng: position.lng, at: new Date(position.at).toISOString() },
      eta_seconds: etaAt === null ? null : Math.max(0, Math.round((etaAt - Date.now()) / 1000)),
      eta_at: etaAt === null ? null : new Date(etaAt).toISOString(),
    };
    out.send(event, eventId);
  };
  /** Only tells about an ETA that moved by a minute or more. Smaller steps are noise. */
  const tellEta = () => {
    const now = estimate();
    if (!now || !etaAt || Math.abs(now - etaAt) < 60_000) return;
    etaAt = now;
    tell('eta');
  };
  const follow = async () => {
    unfollow();
    unfollow = () => {};
    live.newest = null;
    homes.checkedAt = 0;
    if (!order.rider_id) return;
    unfollow = subscribe(riderChannel(order.rider_id), (message) => {
      live.newest = JSON.parse(message) as Position;
      live.moved = true;
      bell.ring();
    });
    const last = await lastPosition(order.rider_id).catch(() => null); // Redis down: go on without a position
    live.newest ??= isOnline(last) ? last : null;
  };

  try {
    await follow();
    await locate();
    etaAt = estimate();
    tell('snapshot', order.lastEvent);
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
          await locate();
          etaAt = estimate();
          tell(entry.type === 'RIDER_ASSIGNED' ? 'assigned' : 'status', entry.id);
          if (isOver(order)) return; // customers can't keep watching the rider
          if (entry.type === 'RIDER_REMOVED' && order.viewer.role === 'rider') return; // not their order any more
        }
      }

      const moved = live.moved; // several pings while we were busy: only the latest matters
      live.moved = false; // before looking, so that a ping which comes in meanwhile gets its own turn
      if (moved || beat) await locate();
      if (moved) {
        if (!hidden) {
          etaAt = estimate();
          tell('location');
        } else if (!toldHidden) tell('eta'); // once, so that the app stops showing where the rider was
        else tellEta();
      } else if (beat && toldOnline && !isOnline(position)) {
        tell('rider_offline'); // keeps the last ETA for now: the rider may only be in a tunnel
      } else if (beat && (!order.rider_id || isOnline(position) || (etaAt !== null && etaAt <= Date.now()))) {
        // Time passes without news, such as a slow kitchen or a silent rider: the ETA has to move back.
        tellEta();
      }
      if (beat) {
        await out.heartbeat();
        nextBeat = Date.now() + heartbeatMs;
      }
    }
  } finally {
    stop.removeEventListener('abort', bell.ring);
    unfollow();
    stopListening();
  }
}
