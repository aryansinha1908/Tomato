import type pg from 'pg';
import type { AuthUser } from '../auth/token.js';
import type { OrderStatus } from './order.schema.js';
import { area } from './privacy.js';

// Small SQL pieces shared by orders, payments and dispatch.
// Lock in this order everywhere: order, then offer, then rider. Then two transactions
// can never each hold a lock the other is waiting for (a deadlock).

export type Db = pg.ClientBase | pg.Pool;

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  total: number;
  drop_lat: number;
  drop_lng: number;
  idempotency_key: string;
  request_hash: string;
  promised_at: Date | null;
  placed_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  notes: string | null;
  cancel_reason: string | null;
  refund_owed: number;
  refunded: number;
};

export type ItemRow = { menu_item_id: string | null; name: string; unit_price: number; qty: number };

/** Reads the order and locks it until the transaction ends. Others wanting it wait. */
export async function lockOrder(db: pg.ClientBase, id: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  return rows[0];
}

export async function addEvent(
  db: Db,
  orderId: string,
  type: string,
  data: object = {},
  actorId: string | null = null,
): Promise<void> {
  await db.query('INSERT INTO order_events (order_id, type, data, actor_id) VALUES ($1, $2, $3, $4)', [
    orderId,
    type,
    data,
    actorId,
  ]);
}

/** Gives a rider back one slot. The CHECK on riders makes going below 0 an error, not a silent bug. */
export async function releaseSlot(db: Db, riderId: string): Promise<void> {
  await db.query('UPDATE riders SET slots_used = slots_used - 1 WHERE id = $1', [riderId]);
}

export async function loadItems(db: Db, orderIds: string[]): Promise<Map<string, ItemRow[]>> {
  const { rows } = await db.query<ItemRow & { order_id: string }>(
    `SELECT order_id, menu_item_id, name, unit_price, qty FROM order_items
      WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, line_no`,
    [orderIds],
  );
  const byOrder = new Map<string, ItemRow[]>(orderIds.map((id) => [id, []]));
  for (const { order_id, ...item } of rows) byOrder.get(order_id)!.push(item);
  return byOrder;
}

/**
 * Orders as this user may see them. The exact address and the notes are for the people who need them:
 * the customer, admins, and the assigned rider until the order is over. Everyone else sees the area.
 * Internal columns such as the idempotency key stay hidden.
 */
export async function viewOrders(db: Db, orders: OrderRow[], user: AuthUser) {
  const items = await loadItems(db, orders.map((o) => o.id));
  const { rows } = await db.query<{ id: string; name: string; lat: number; lng: number }>(
    'SELECT r.id, u.name, r.lat, r.lng FROM restaurants r JOIN users u ON u.id = r.id WHERE r.id = ANY($1::uuid[])',
    [[...new Set(orders.map((o) => o.restaurant_id))]],
  );
  const shops = new Map(rows.map(({ id, ...shop }) => [id, shop]));

  return orders.map((o) => {
    const carriesIt = o.rider_id === user.id && (o.status === 'READY' || o.status === 'PICKED_UP');
    const seesAll = user.role === 'admin' || o.customer_id === user.id || carriesIt;
    const drop = { lat: o.drop_lat, lng: o.drop_lng };
    return {
      id: o.id,
      status: o.status,
      total: o.total,
      customer_id: o.customer_id,
      restaurant_id: o.restaurant_id,
      rider_id: o.rider_id,
      pickup: shops.get(o.restaurant_id)!,
      drop: seesAll ? drop : area(drop),
      items: items.get(o.id)!,
      notes: seesAll || user.role === 'restaurant' ? o.notes : null,
      cancel_reason: o.cancel_reason,
      refund_due: o.refund_owed > 0,
      refund_owed: o.refund_owed,
      refunded: o.refunded,
      promised_at: o.promised_at,
      placed_at: o.placed_at,
      paid_at: o.paid_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    };
  });
}

export const viewOrder = async (db: Db, order: OrderRow, user: AuthUser) =>
  (await viewOrders(db, [order], user))[0]!;
