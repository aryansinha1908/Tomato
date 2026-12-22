import { pool } from '../../infra/postgres.js';
import { subscribe } from '../../infra/pubsub.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/token.js';
import { lastPosition, ONLINE_MS, type Position, riderChannel } from '../locations/location.store.js';
import { secondsLeft, type Trip } from '../orders/eta.js';
import type { OrderRow } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { isParty } from '../orders/transitions.js';
import { orderChannel } from './tracking.channel.js';
import type { TrackEvent } from './tracking.schema.js';

// Postgres decides, Redis suggests: a Redis message only wakes the stream up. What it sends comes
// from order_events, the order's history. So nothing is skipped, repeated or out of order.

export type TrackedOrder = Trip & { id: string; rider_id: string | null; lastEvent: string };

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
    prep_minutes: row.prep_minutes,
    pickup: { lat: row.lat, lng: row.lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    lastEvent: row.last_event,
  };
}

type HistoryRow =
  | { id: string; type: 'STATUS_CHANGED'; data: { to: OrderStatus }; created_at: Date }
  | { id: string; type: 'RIDER_ASSIGNED'; data: { rider_id: string }; created_at: Date };

async function historyAfter(orderId: string, lastEvent: string): Promise<HistoryRow[]> {
  const { rows } = await pool.query<HistoryRow>(
    `SELECT id, type, data, created_at FROM order_events
      WHERE order_id = $1 AND id > $2 AND type IN ('STATUS_CHANGED', 'RIDER_ASSIGNED') ORDER BY id`,
    [orderId, lastEvent],
  );
  return rows;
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
  const unsubscribe: (() => void)[] = [];
  const live = { changed: false, moved: false, position: null as Position | null };
  let etaAt: number | null = null;
  let toldOnline = false;

  const isOnline = () => live.position !== null && live.position.at > Date.now() - ONLINE_MS;
  const estimate = () => {
    const seconds = secondsLeft(order, live.position);
    return seconds === null ? null : Date.now() + seconds * 1000;
  };
  const tell = (type: TrackEvent['type'], eventId?: string) => {
    toldOnline = isOnline();
    const event: TrackEvent = {
      type,
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      rider_online: toldOnline,
      location: live.position && { ...live.position, at: new Date(live.position.at).toISOString() },
      eta_seconds: etaAt === null ? null : Math.max(0, Math.round((etaAt - Date.now()) / 1000)),
      eta_at: etaAt === null ? null : new Date(etaAt).toISOString(),
    };
    out.send(event, eventId);
  };
  const follow = async (riderId: string) => {
    unsubscribe.push(
      subscribe(riderChannel(riderId), (message) => {
        live.position = JSON.parse(message) as Position;
        live.moved = true;
        bell.ring();
      }),
    );
    const last = await lastPosition(riderId).catch(() => null); // Redis down: go on without a position
    live.position ??= last;
  };

  try {
    if (order.rider_id) await follow(order.rider_id);
    etaAt = estimate();
    tell('snapshot', order.lastEvent);
    if (isOver(order)) return;

    const look = () => {
      live.changed = true;
      bell.ring();
    };
    // Also look once when it becomes active: something may have changed since the snapshot.
    unsubscribe.push(subscribe(orderChannel(order.id), look, look));

    for (let nextBeat = Date.now() + heartbeatMs; ; ) {
      await bell.wait(nextBeat - Date.now());
      if (stop.aborted) return;
      const beat = Date.now() >= nextBeat;

      if (live.changed || beat) {
        live.changed = false;
        for (const entry of await historyAfter(order.id, order.lastEvent)) {
          order.lastEvent = entry.id;
          if (entry.type === 'RIDER_ASSIGNED') {
            order.rider_id = entry.data.rider_id;
            await follow(order.rider_id);
          } else {
            order.status = entry.data.to;
            if (order.status === 'ACCEPTED') order.accepted_at = entry.created_at;
          }
          etaAt = estimate();
          tell(entry.type === 'RIDER_ASSIGNED' ? 'assigned' : 'status', entry.id);
          if (isOver(order)) return; // customers can't keep watching the rider
        }
      }

      if (live.moved) {
        live.moved = false; // several pings while we were busy: only the latest matters
        etaAt = estimate();
        tell('location');
      } else if (beat && toldOnline && !isOnline()) {
        tell('rider_offline'); // keeps the last ETA: we don't know anything newer
      } else if (beat && (!order.rider_id || isOnline())) {
        // Time passes without news, such as a slow kitchen or no free rider: the ETA has to move back.
        const now = estimate();
        if (now && etaAt && Math.abs(now - etaAt) >= 60_000) {
          etaAt = now;
          tell('eta');
        }
      }
      if (beat) {
        out.heartbeat();
        nextBeat = Date.now() + heartbeatMs;
      }
    }
  } finally {
    stop.removeEventListener('abort', bell.ring);
    for (const fn of unsubscribe) fn();
  }
}
