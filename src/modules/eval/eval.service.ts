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
