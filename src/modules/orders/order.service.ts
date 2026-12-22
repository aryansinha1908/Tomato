import { createHash } from 'node:crypto';
import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import type { AuthUser } from '../auth/token.js';
import { secondsLeft } from './eta.js';
import { emitOrderChange } from './order.events.js';
import {
  addEvent,
  type Db,
  type ItemRow,
  loadItems,
  lockOrder,
  type OrderRow,
  releaseSlot,
  toView,
} from './order.queries.js';
import type { CreateOrderInput, OrderStatus } from './order.schema.js';
import { decide, isParty } from './transitions.js';

const notFound = () => new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');

// Used in test mode when the body has no items: test restaurants have no menu.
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
async function replay(db: Db, order: OrderRow, hash: string) {
  if (order.request_hash !== hash) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different order. Use a new key for a new order',
    );
  }
  const items = await loadItems(db, [order.id]);
  return { order: toView(order, items.get(order.id)!), replayed: true };
}

/** Prices come from the menu, never from the client. */
async function priceLines(
  db: Db,
  restaurantId: string,
  items: NonNullable<CreateOrderInput['items']>,
): Promise<ItemRow[]> {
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
      // Only reachable in test mode: the schema rejects these otherwise.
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
export async function createOrder(customerId: string, key: string, input: CreateOrderInput) {
  const hash = requestHash(input);
  return tx(async (db) => {
    const existing = await findByKey(db, customerId, key);
    if (existing) return replay(db, existing, hash);

    const { rows } = await db.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [input.restaurant_id],
    );
    const shop = rows[0];
    if (!shop) throw new ApiError(422, 'UNKNOWN_RESTAURANT', 'No restaurant has this id');

    const lines = await priceLines(db, input.restaurant_id, input.items ?? [TEST_ITEM]);
    const total = lines.reduce((sum, l) => sum + l.unit_price * l.qty, 0);
    const drop = input.drop ?? shop; // no drop only happens in test mode

    // If another request with this key is mid-insert, this waits for it to finish.
    // If it committed, we insert nothing and return its order instead.
    const inserted = await db.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, total, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, input.restaurant_id, total, drop.lat, drop.lng, key, hash],
    );
    const order = inserted.rows[0];
    if (!order) return replay(db, (await findByKey(db, customerId, key))!, hash);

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
    return { order: toView(order, lines), replayed: false };
  });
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
  const items = await loadItems(pool, [id]);
  return toView(order, items.get(id)!);
}

// Each role sees its own orders. The column names come from this fixed list, never from input.
const ownerColumn = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' } as const;

/** The 50 most recent orders this user can see, newest first. */
export async function listOrders(user: AuthUser, filter: { status?: OrderStatus | undefined }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (user.role !== 'admin') {
    params.push(user.id);
    where.push(`${ownerColumn[user.role]} = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    where.push(`status = $${params.length}`);
  }
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY placed_at DESC LIMIT 50`,
    params,
  );
  const items = await loadItems(pool, rows.map((o) => o.id));
  return rows.map((o) => toView(o, items.get(o.id)!));
}

// ---------- changing status ----------

const stampColumn = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
} as const;

/** The first ETA. An order that arrives later than this is late (M7). */
async function promiseSeconds(db: Db, order: OrderRow): Promise<number> {
  const { rows } = await db.query<{ lat: number; lng: number; prep_minutes: number }>(
    'SELECT lat, lng, prep_minutes FROM restaurants WHERE id = $1',
    [order.restaurant_id],
  );
  const { lat, lng, prep_minutes } = rows[0]!;
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  return secondsLeft({ status: 'ACCEPTED', accepted_at: null, prep_minutes, pickup: { lat, lng }, drop }, null)!;
}

/**
 * Moves a locked order to `to` and does what that move requires. Callers check the move is
 * allowed first. Also used by the payment webhook (M6).
 */
export async function applyTransition(
  db: pg.ClientBase,
  order: OrderRow,
  to: Exclude<OrderStatus, 'PLACED'>,
  actorId: string | null,
  data: object = {},
): Promise<OrderRow> {
  const promise = to === 'ACCEPTED' ? await promiseSeconds(db, order) : null;
  const { rows } = await db.query<OrderRow>(
    `UPDATE orders SET status = $2, ${stampColumn[to]} = now(),
            promised_at = coalesce(now() + $3::float * interval '1 second', promised_at)
      WHERE id = $1 RETURNING *`,
    [order.id, to, promise],
  );
  await addEvent(db, order.id, 'STATUS_CHANGED', { from: order.status, to, ...data }, actorId);

  // A slot is held from the moment an offer is sent until the order is delivered or cancelled.
  if (to === 'DELIVERED' && order.rider_id) await releaseSlot(db, order.rider_id);
  if (to === 'CANCELLED') {
    // Locks the offer (after the order), then the rider: the same order as dispatch.
    const offers = await db.query<{ id: string; rider_id: string }>(
      `UPDATE offers SET status = 'CANCELLED'
        WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING id, rider_id`,
      [order.id],
    );
    for (const offer of offers.rows) {
      await releaseSlot(db, offer.rider_id);
      await addEvent(db, order.id, 'OFFER_CANCELLED', { offer_id: offer.id, rider_id: offer.rider_id }, actorId);
    }
  }
  return rows[0]!;
}

export async function changeStatus(
  user: AuthUser,
  orderId: string,
  input: { status: OrderStatus; reason?: string | undefined },
) {
  const result = await tx(async (db) => {
    // The lock makes simultaneous changes to one order take turns. Each one then
    // sees the status the previous one left, so two can't both pass the check.
    const order = await lockOrder(db, orderId);
    if (!order) throw notFound();
    const decision = decide(order, user, input.status);
    if (decision.kind === 'unchanged') return { order, from: null };
    const to = decision.transition.to as Exclude<OrderStatus, 'PLACED'>;
    const updated = await applyTransition(db, order, to, user.id, input.reason ? { reason: input.reason } : {});
    return { order: updated, from: order.status };
  });

  // Only now, after the commit, tell the rest of the system.
  if (result.from) {
    await emitOrderChange({
      orderId,
      from: result.from,
      to: result.order.status,
      actorId: user.id,
      at: new Date(),
    });
  }
  const items = await loadItems(pool, [orderId]);
  return toView(result.order, items.get(orderId)!);
}
