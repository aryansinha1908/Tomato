import { createHash } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/token.js';
import { checkStillActive, isShared } from '../auth/access.js';
import { isOnline, lastPosition } from '../locations/location.store.js';
import { reportProblem } from '../ops/problems.js';
import { metresBetween, secondsLeft } from './eta.js';
import { emitOrderChange } from './order.events.js';
import {
  addEvent,
  type Db,
  type ItemRow,
  lockOrder,
  type OrderRow,
  releaseSlot,
  settle,
  viewOrder,
  viewOrders,
} from './order.queries.js';
import type { CreateOrderInput, ListQuery, OrderStatus } from './order.schema.js';
import { decide, isParty } from './transitions.js';

const notFound = () => new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

/** Farther than this, the food is cold. Often it means that latitude and longitude are swapped. */
export const MAX_DELIVERY_KM = 25;
const MAX_TEST_KM = 200; // simulated cities can be large, but not that large

// Used in test mode when the body has no items and the restaurant has no menu.
const TEST_ITEM = { name: 'Test item', price: 100, qty: 1 };

// ---------- creating an order ----------

/** JSON with sorted keys, so the same body always gives the same hash whatever its key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const requestHash = (input: CreateOrderInput) =>
  createHash('sha256').update(canonical(input)).digest('hex');

async function findByKey(db: Db, customerId: string, key: string) {
  const { rows } = await db.query<OrderRow>(
    'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, key],
  );
  return rows[0];
}

/** The key was used before: same body means a retry, a different body is a client bug. */
async function replay(db: Db, order: OrderRow, hash: string, customer: AuthUser) {
  if (order.request_hash !== hash) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different order. Use a new key for a new order',
    );
  }
  return { order: await viewOrder(db, order, customer), replayed: true };
}

/**
 * Prices come from the menu. The one exception: test restaurants have no menu, so in test mode an order
 * may bring its own names and prices there. Where there is a menu, that is refused.
 */
async function priceLines(db: Db, restaurantId: string, items: CreateOrderInput['items']): Promise<ItemRow[]> {
  if (!items || items.some((i) => !i.menu_item_id)) {
    // Only reachable in test mode: the schema rejects these otherwise.
    const { rowCount } = await db.query('SELECT 1 FROM menu_items WHERE restaurant_id = $1 LIMIT 1', [restaurantId]);
    if (rowCount) {
      throw new ApiError(422, 'MENU_ITEM_REQUIRED', 'This restaurant has a menu, so order by menu_item_id. See GET /api/restaurants/:id/menu');
    }
    items ??= [TEST_ITEM];
  }
  const ids = [...new Set(items.flatMap((i) => (i.menu_item_id ? [i.menu_item_id] : [])))];
  const menu = new Map<string, { name: string; price: number }>();
  if (ids.length) {
    const { rows } = await db.query<{ id: string; name: string; price: number }>(
      `SELECT id, name, price FROM menu_items
        WHERE restaurant_id = $1 AND id = ANY($2::uuid[]) AND available`,
      [restaurantId, ids],
    );
    for (const r of rows) menu.set(r.id, r);
  }

  const missing = items.flatMap((item, n) =>
    item.menu_item_id && !menu.has(item.menu_item_id)
      ? [{ path: `items.${n}.menu_item_id`, message: "Not on this restaurant's menu, or not available" }]
      : [],
  );
  if (missing.length) {
    throw new ApiError(422, 'MENU_ITEM_UNAVAILABLE', 'Some items cannot be ordered', missing);
  }

  return items.map((item) => {
    if (!item.menu_item_id) {
      return { menu_item_id: null, name: item.name!, unit_price: item.price!, qty: item.qty };
    }
    const found = menu.get(item.menu_item_id)!;
    return { menu_item_id: item.menu_item_id, name: found.name, unit_price: found.price, qty: item.qty };
  });
}

/**
 * Creates the order, or returns the one already made with this key.
 * The unique (customer_id, idempotency_key) constraint is what stops duplicates:
 * the first SELECT is only a shortcut for retries that arrive later.
 */
export async function createOrder(customer: AuthUser, key: string, input: CreateOrderInput, testMode = false) {
  const customerId = customer.id;
  const hash = requestHash(input);
  const result = await tx(async (db) => {
    const existing = await findByKey(db, customerId, key);
    if (existing) return replay(db, existing, hash, customer);

    // Both accounts stay locked until the order is saved. So nobody deletes or blocks one of them in between,
    // and leaves an order that belongs to nobody.
    await checkStillActive(db, customerId);
    const { rows } = await db.query<{ lat: number; lng: number; accepting_orders: boolean }>(
      `SELECT r.lat, r.lng, r.accepting_orders FROM restaurants r JOIN users u ON u.id = r.id
        WHERE r.id = $1 AND u.status = 'active' AND (NOT u.is_test OR $2) FOR SHARE OF u`,
      [input.restaurant_id, testMode],
    );
    const shop = rows[0];
    if (!shop) throw new ApiError(422, 'UNKNOWN_RESTAURANT', 'No restaurant with this id takes orders');
    if (!shop.accepting_orders) throw new ApiError(422, 'RESTAURANT_CLOSED', 'This restaurant takes no orders at the moment');

    const drop = input.drop ?? { lat: shop.lat, lng: shop.lng }; // no drop only happens in test mode
    const maxKm = testMode ? MAX_TEST_KM : MAX_DELIVERY_KM;
    if (metresBetween(shop, drop) > maxKm * 1000) {
      throw new ApiError(422, 'TOO_FAR', `The drop is more than ${maxKm} km from the restaurant. Check that lat and lng aren't swapped`);
    }
    const lines = await priceLines(db, input.restaurant_id, input.items);
    const total = lines.reduce((sum, l) => sum + l.unit_price * l.qty, 0);
    // It would wait forever for a payment of 0.
    if (total === 0) throw new ApiError(422, 'NOTHING_TO_PAY', 'Add something that costs money');

    // If another request with this key is mid-insert, this waits for it to finish.
    // If it committed, we insert nothing and return its order instead.
    const inserted = await db.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, total, drop_lat, drop_lng, idempotency_key, request_hash, notes, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, input.restaurant_id, total, drop.lat, drop.lng, key, hash, input.notes || null, input.address || null],
    );
    const order = inserted.rows[0];
    if (!order) return replay(db, (await findByKey(db, customerId, key))!, hash, customer);

    await db.query(
      `INSERT INTO order_items (order_id, line_no, menu_item_id, name, unit_price, qty)
       SELECT $1, t.n, t.menu_item_id, t.name, t.unit_price, t.qty
         FROM unnest($2::uuid[], $3::text[], $4::int[], $5::int[])
              WITH ORDINALITY AS t(menu_item_id, name, unit_price, qty, n)`,
      [
        order.id,
        lines.map((l) => l.menu_item_id),
        lines.map((l) => l.name),
        lines.map((l) => l.unit_price),
        lines.map((l) => l.qty),
      ],
    );
    await addEvent(db, order.id, 'ORDER_PLACED', { total }, customerId);
    return { order: await viewOrder(db, order, customer), replayed: false };
  });
  if (!result.replayed) announceChange(result.order.id, null, 'PLACED', customerId);
  return result;
}

// ---------- reading ----------

async function riderHasOffer(riderId: string, orderId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'",
    [orderId, riderId],
  );
  return rowCount === 1;
}

/** Its customer, restaurant, assigned rider, a rider it is offered to, or an admin. */
export async function getOrder(user: AuthUser, id: string) {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  const order = rows[0];
  if (!order) throw notFound();
  if (!isParty(order, user) && !(user.role === 'rider' && (await riderHasOffer(user.id, id)))) {
    throw new ApiError(403, 'FORBIDDEN', 'This is not your order');
  }
  return viewOrder(pool, order, user);
}

// Each role sees its own orders. The column names come from this fixed list, never from input.
const ownerColumn = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' } as const;

/** One page of the orders this user can see, newest first. `next` leads to the following page. */
export async function listOrders(user: AuthUser, query: ListQuery) {
  const where: string[] = [];
  const params: unknown[] = [];
  const only = (condition: string, value: unknown) => {
    if (value === undefined) return;
    params.push(value);
    where.push(condition.replace('?', `$${params.length}`));
  };
  if (user.role !== 'admin') only(`${ownerColumn[user.role]} = ?`, user.id);
  only('status = ?', query.status);
  only('customer_id = ?', query.customer_id);
  only('restaurant_id = ?', query.restaurant_id);
  only('rider_id = ?', query.rider_id);
  only('placed_at >= ?', query.from && new Date(query.from)); // a Date, because Postgres refuses some time zones
  only('placed_at < ?', query.to && new Date(query.to));
  if (query.refund_due !== undefined) where.push(query.refund_due ? 'refund_owed > 0' : 'refund_owed = 0');
  // Continues after the last order of the page before. Counting pages instead would skip orders when some
  // of them change status in between.
  only('(placed_at, id) < (SELECT placed_at, id FROM orders WHERE id = ?)', query.after);

  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY placed_at DESC, id DESC LIMIT ${query.limit + 1}`, // one more, to see whether there is a next page
    params,
  );
  const page = rows.slice(0, query.limit);
  return { orders: await viewOrders(pool, page, user), next: rows.length > page.length ? page.at(-1)!.id : null };
}

// ---------- changing status ----------

const stampColumn = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
} as const;

const PROMISE_STEP_S = 5 * 60;

/** The first ETA, rounded up. An order that arrives later than this is late. */
function promiseSeconds(order: OrderRow): number {
  const nothingYet = { accepted_at: null, ready_at: null, assigned_at: null, picked_up_at: null };
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const seconds = secondsLeft({ status: 'ACCEPTED', ...nothingYet, prep_minutes: order.prep_minutes, pickup, drop }, null)!;
  // Rounded, because the exact seconds would tell everyone who sees them how far away the customer lives.
  return Math.ceil(seconds / PROMISE_STEP_S) * PROMISE_STEP_S;
}

/**
 * Moves a locked order to `to` and does what that move requires. Callers check the move is
 * allowed first. Also used by the payment webhook.
 */
export async function applyTransition(
  db: pg.ClientBase,
  order: OrderRow,
  to: Exclude<OrderStatus, 'PLACED'>,
  actorId: string | null,
  data: { reason?: string | undefined; rider_distance_m?: number | null } = {},
): Promise<OrderRow> {
  const { rows } = await db.query<OrderRow>(
    `UPDATE orders SET status = $2, ${stampColumn[to]} = now(),
            promised_at = coalesce(now() + $3::float * interval '1 second', promised_at), cancel_reason = $4
      WHERE id = $1 RETURNING *`,
    [order.id, to, to === 'ACCEPTED' ? promiseSeconds(order) : null, (to === 'CANCELLED' && data.reason) || null],
  );
  await addEvent(db, order.id, 'STATUS_CHANGED', { from: order.status, to, ...data }, actorId);

  // A slot is held from the moment an offer is sent until the order is delivered or cancelled.
  if (to === 'DELIVERED' && order.rider_id) await releaseSlot(db, order.rider_id);
  if (to !== 'CANCELLED') return rows[0]!;
  await withdrawOffer(db, order.id, actorId);
  return settle(db, order.id); // whatever the customer paid has to go back
}

/** Ends the order's open or accepted offer, if there is one. The order must be locked. */
async function withdrawOffer(db: pg.ClientBase, orderId: string, actorId: string | null): Promise<void> {
  // Locks the offer (after the order), then the rider: the same order as dispatch.
  const { rows } = await db.query<{ id: string; rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED'
      WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING id, rider_id`,
    [orderId],
  );
  for (const offer of rows) {
    await releaseSlot(db, offer.rider_id);
    await addEvent(db, orderId, 'OFFER_CANCELLED', { offer_id: offer.id, rider_id: offer.rider_id }, actorId);
  }
}

/** Only call this after the commit. Doesn't wait: Redis may be slow, and the sweep repairs what gets lost. */
export function announceChange(orderId: string, from: OrderStatus | null, to: OrderStatus, actorId: string | null): void {
  waitUntil(emitOrderChange({ orderId, from, to, actorId, at: new Date() }));
}

const NOT_THERE_M = 500;

/** How far the rider is from where they say they are, in metres. Undefined if Redis can't tell us. */
async function riderDistance(order: { lat: number; lng: number }, riderId: string): Promise<number | null | undefined> {
  try {
    const last = await lastPosition(riderId);
    return isOnline(last) ? Math.round(metresBetween(last, order)) : null; // null: no signal
  } catch {
    return undefined;
  }
}

export async function changeStatus(
  user: AuthUser,
  orderId: string,
  input: { status: OrderStatus; reason?: string | undefined },
) {
  const evidence = await whereIsTheRider(user, orderId, input.status);
  const result = await tx(async (db) => {
    // The lock makes simultaneous changes to one order take turns. Each one then
    // sees the status the previous one left, so two can't both pass the check.
    const order = await lockOrder(db, orderId);
    if (!order) throw notFound();
    const decision = decide(order, user, input.status);
    if (decision.kind === 'unchanged') return { order, from: null };
    const to = decision.transition.to as Exclude<OrderStatus, 'PLACED'>;
    const data = { ...(input.reason && { reason: input.reason }), ...evidence };
    const updated = await applyTransition(db, order, to, user.id, data);
    return { order: updated, from: order.status };
  });

  if (result.from) {
    announceChange(orderId, result.from, result.order.status, user.id);
    const distance = evidence?.rider_distance_m;
    if (distance === null || (distance !== undefined && distance > NOT_THERE_M)) {
      // The change is saved, so failing to note this mustn't fail the request.
      await reportProblem('RIDER_NOT_THERE', { subject: `${orderId} ${input.status} ${user.id}`, orderId, data: evidence })
        .catch((err: Error) => console.error('Problem not saved:', err.message));
    }
  }
  return viewOrder(pool, result.order, user);
}

/**
 * The evidence for "picked up" and "delivered": how far the rider was from the restaurant or the customer.
 * It is written into the order's history, and a rider who wasn't there becomes a problem for ops. It doesn't
 * refuse the move: GPS fails inside buildings, and an honest rider at the door must be able to go on.
 */
async function whereIsTheRider(user: AuthUser, orderId: string, to: OrderStatus) {
  if (user.role !== 'rider' || (to !== 'PICKED_UP' && to !== 'DELIVERED')) return undefined;
  const place = to === 'PICKED_UP' ? 'pickup' : 'drop';
  const { rows } = await pool.query<{ lat: number; lng: number }>(
    `SELECT ${place}_lat AS lat, ${place}_lng AS lng FROM orders WHERE id = $1 AND rider_id = $2`,
    [orderId, user.id],
  );
  if (!rows[0]) return undefined; // not their order: decide() says so
  const distance = await riderDistance(rows[0], user.id);
  return distance === undefined ? undefined : { rider_distance_m: distance };
}

// Every accepted order shows the rider an address. Giving back this many in a day looks like collecting them.
const MAX_GIVEN_BACK = 5;

/**
 * Takes the order away from its rider. Riders can give an order back before they pick it up, and dispatch
 * finds another one. Admins can also do it afterwards, when a rider has vanished with the food. Then the
 * restaurant has to cook it again, unless the food came back.
 */
export async function removeRider(user: AuthUser, orderId: string, { reason, food_is_back }: { reason?: string | undefined; food_is_back: boolean }) {
  const { before, after } = await tx(async (db) => {
    const order = await lockOrder(db, orderId);
    if (!order) throw notFound();
    if (user.role !== 'admin' && !(user.role === 'rider' && order.rider_id === user.id)) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the assigned rider or an admin can do this');
    }
    const possible = order.status === 'READY' || (order.status === 'PICKED_UP' && user.role === 'admin');
    if (!order.rider_id || !possible) {
      throw new ApiError(409, 'NO_RIDER_TO_REMOVE', `Not possible: the order is ${order.status}${order.rider_id ? '' : ' and has no rider'}`);
    }
    await withdrawOffer(db, orderId, user.id);
    const foodIsLost = order.status === 'PICKED_UP' && !food_is_back;
    const { rows } = await db.query<OrderRow>(
      `UPDATE orders SET rider_id = NULL, assigned_at = NULL, picked_up_at = NULL,
              ${foodIsLost ? "status = 'ACCEPTED', accepted_at = now(), ready_at = NULL, remakes = remakes + 1" : "status = 'READY'"}
        WHERE id = $1 RETURNING *`,
      [orderId],
    );
    const to = rows[0]!.status;
    await addEvent(db, orderId, 'RIDER_REMOVED', { rider_id: order.rider_id, from: order.status, to, reason }, user.id);
    if (user.role === 'rider') await pauseIfTooMany(db, user.id);
    return { before: order, after: rows[0]! };
  });
  announceChange(orderId, before.status, after.status, user.id); // looks for a new rider, and tells the customer
  return viewOrder(pool, after, user);
}

async function pauseIfTooMany(db: pg.ClientBase, riderId: string): Promise<void> {
  const { rows } = await db.query<{ times: number }>(
    `SELECT count(*)::int AS times FROM order_events
      WHERE type = 'RIDER_REMOVED' AND actor_id = $1 AND created_at > now() - interval '24 hours'`,
    [riderId],
  );
  if (rows[0]!.times < MAX_GIVEN_BACK || (await isShared(riderId))) return;
  await db.query("UPDATE riders SET paused_until = now() + interval '24 hours' WHERE id = $1", [riderId]);
  await reportProblem('RIDER_GIVES_BACK', { subject: riderId, data: { in_24_hours: rows[0]!.times }, again: true }, db);
}

// ---------- when something is wrong ----------

async function checkIsTheirs(customer: AuthUser, orderId: string): Promise<void> {
  const { rows } = await pool.query<{ customer_id: string }>('SELECT customer_id FROM orders WHERE id = $1', [orderId]);
  if (!rows[0]) throw notFound();
  if (rows[0].customer_id !== customer.id) throw new ApiError(403, 'FORBIDDEN', 'This is not your order');
}

/** The customer says something is wrong. It goes to a person, also after the delivery. */
export async function reportOrder(customer: AuthUser, orderId: string, message: string): Promise<void> {
  await checkIsTheirs(customer, orderId);
  const { rowCount: open } = await pool.query(
    "SELECT 1 FROM problems WHERE order_id = $1 AND kind = 'CUSTOMER_REPORT' AND resolved_at IS NULL LIMIT 1",
    [orderId],
  );
  await addEvent(pool, orderId, 'CUSTOMER_REPORT', { message }, customer.id);
  // Each report is its own entry, unless it is word for word the same. Only the first open one rings the alarm.
  const subject = `${orderId} ${createHash('sha256').update(message).digest('hex').slice(0, 12)}`;
  await reportProblem('CUSTOMER_REPORT', { subject, orderId, data: { message }, again: true, quiet: Boolean(open) });
}

/** What the customer reported about this order, and what we answered. The newest first. */
export async function listReports(customer: AuthUser, orderId: string) {
  await checkIsTheirs(customer, orderId);
  const { rows } = await pool.query(
    `SELECT coalesce(data->>'message', '') AS message, created_at AS sent_at, resolved_at AS closed_at, reply
       FROM problems WHERE order_id = $1 AND kind = 'CUSTOMER_REPORT' ORDER BY id DESC LIMIT 50`,
    [orderId],
  );
  return rows;
}
