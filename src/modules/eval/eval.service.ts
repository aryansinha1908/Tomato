import type pg from 'pg';
import { tx } from '../../infra/postgres.js';
import type { Role } from '../auth/auth.schema.js';
import { signToken } from '../auth/token.js';
import type { ActorsInput } from './eval.schema.js';

// One query per role however many we need. No password, so nobody can log in as them, and `is_test`, so
// their tokens stop working when test mode is switched off.
async function insertUsers(db: pg.ClientBase, role: Role, count: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO users (role, name, is_test)
     SELECT $1::user_role, 'Test ' || $1::text || ' ' || n, true FROM generate_series(1, $2::int) n
     RETURNING id`,
    [role, count],
  );
  return rows.map((r) => r.id);
}

export async function createActors(input: ActorsInput) {
  const ids = await tx(async (db) => {
    const customers = await insertUsers(db, 'customer', input.customers);
    const restaurants = await insertUsers(db, 'restaurant', input.restaurants);
    const riders = await insertUsers(db, 'rider', input.riders);

    // Exactly at `near`: the response has no positions, so tests can only measure from there.
    await db.query(
      'INSERT INTO restaurants (id, lat, lng) SELECT unnest($1::uuid[]), $2, $3',
      [restaurants, input.near.lat, input.near.lng],
    );
    // Riders get no position. They stay offline until their first ping.
    await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [
      riders,
      input.rider_capacity,
    ]);
    return { customers, restaurants, riders };
  });

  const withToken = (role: Role) => (id: string) => ({ id, token: signToken({ id, role }) });
  return {
    riders: ids.riders.map(withToken('rider')).map((r) => ({ ...r, capacity: input.rider_capacity })),
    restaurants: ids.restaurants.map(withToken('restaurant')),
    customers: ids.customers.map(withToken('customer')),
  };
}

/**
 * Part of the hourly housekeeping: test users who did nothing for a day are deleted, or they would fill the free
 * database. Their tokens have run out by then. Those with an order, an offer or a menu stay.
 */
export async function deleteUnusedActors(db: pg.Pool): Promise<number> {
  const { rowCount } = await db.query(
    `WITH unused AS (
       SELECT id FROM users u
        WHERE is_test AND email IS NULL AND password_hash IS NULL AND status = 'active' AND created_at < now() - interval '25 hours'
          AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM orders WHERE restaurant_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM offers WHERE rider_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM menu_items WHERE restaurant_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM logouts WHERE user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM account_events WHERE user_id = u.id)
        LIMIT 5000),
     riders AS (DELETE FROM riders WHERE id IN (SELECT id FROM unused)),
     restaurants AS (DELETE FROM restaurants WHERE id IN (SELECT id FROM unused))
     DELETE FROM users WHERE id IN (SELECT id FROM unused)`,
  );
  return rowCount ?? 0;
}
