import { pool } from '../../src/infra/postgres.js';
import type { Role } from '../../src/modules/auth/auth.schema.js';
import { signToken } from '../../src/modules/auth/token.js';
import type { OrderStatus } from '../../src/modules/orders/order.schema.js';

// Builds test data straight in the database, so each test sets up exactly the state it needs.

export type Actor = { id: string; token: string };

export async function makeUser(role: Role, { capacity = 2, status = 'active' } = {}): Promise<Actor> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO users (role, name, status) VALUES ($1::user_role, 'Test ' || $1::text, $2) RETURNING id",
    [role, status],
  );
  const id = rows[0]!.id;
  if (role === 'restaurant') {
    await pool.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, 12.97, 77.59)', [id]);
  }
  if (role === 'rider') await pool.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, capacity]);
  return { id, token: signToken({ id, role }) };
}

export async function makeMenuItem(restaurantId: string, price: number, available = true): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO menu_items (restaurant_id, name, price, available) VALUES ($1, 'Dosa', $2, $3) RETURNING id",
    [restaurantId, price, available],
  );
  return rows[0]!.id;
}

const stamps: Record<OrderStatus, string[]> = {
  PLACED: [],
  ACCEPTED: ['accepted_at'],
  READY: ['accepted_at', 'ready_at'],
  PICKED_UP: ['accepted_at', 'ready_at', 'assigned_at', 'picked_up_at'],
  DELIVERED: ['accepted_at', 'ready_at', 'assigned_at', 'picked_up_at', 'delivered_at'],
  CANCELLED: ['cancelled_at'],
};

/**
 * An order already in `status`, as the real flow would leave it.
 * `offer`: PENDING means offered and waiting; ACCEPTED means the rider took it.
 * Either way the rider holds a slot, unless the order is delivered.
 */
export async function makeOrder(
  status: OrderStatus,
  {
    paid = status !== 'PLACED',
    offer = ['PICKED_UP', 'DELIVERED'].includes(status) ? ('ACCEPTED' as const) : undefined,
  }: { paid?: boolean; offer?: 'PENDING' | 'ACCEPTED' | undefined } = {},
) {
  const customer = await makeUser('customer');
  const restaurant = await makeUser('restaurant');
  const rider = await makeUser('rider');
  const assigned = offer === 'ACCEPTED';
  const timestamps = [...stamps[status], ...(paid ? ['paid_at'] : []), ...(assigned ? ['assigned_at'] : [])];
  const unique = [...new Set(timestamps)];

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, rider_id, status, total, drop_lat, drop_lng,
                         idempotency_key, request_hash, refund_owed ${unique.map((c) => `, ${c}`).join('')})
     VALUES ($1, $2, $3, $4, 240, 12.98, 77.6, gen_random_uuid()::text, 'fixture', $5
             ${unique.map(() => ', now()').join('')})
     RETURNING id`,
    [customer.id, restaurant.id, assigned ? rider.id : null, status, status === 'CANCELLED' && paid ? 240 : 0],
  );
  const id = rows[0]!.id;
  if (paid) {
    await pool.query("INSERT INTO payment_events (id, type, order_id, amount) VALUES ('evt_first_' || $1::text, 'payment.succeeded', $1::uuid, 240)", [id]);
  }
  if (offer) {
    await pool.query(
      `INSERT INTO offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, now() + interval '30 seconds')`,
      [id, rider.id, offer],
    );
    if (status !== 'DELIVERED') await pool.query('UPDATE riders SET slots_used = 1 WHERE id = $1', [rider.id]);
  }
  return { id, customer, restaurant, rider, admin: await makeUser('admin') };
}

export async function slotsUsed(riderId: string): Promise<number> {
  const { rows } = await pool.query<{ slots_used: number }>('SELECT slots_used FROM riders WHERE id = $1', [riderId]);
  return rows[0]!.slots_used;
}

export async function eventTypes(orderId: string): Promise<string[]> {
  const { rows } = await pool.query<{ type: string }>(
    'SELECT type FROM order_events WHERE order_id = $1 ORDER BY id',
    [orderId],
  );
  return rows.map((r) => r.type);
}
