import bcrypt from 'bcrypt';
import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { goOffline } from '../locations/location.store.js';
import { forgetCustomer } from '../orders/privacy.js';
import { forgetAccess, SHARED } from './access.js';
import type { RegisterInput, Role, User } from './auth.schema.js';
import { type AuthUser, signToken, TOKEN_HOURS } from './token.js';

const HASH_ROUNDS = 10;
const UNIQUE_VIOLATION = '23505';
const USER = 'id, role, name, email, status';

// Compared against when the email is unknown, so both failures take the same time.
// Otherwise a fast answer would reveal which emails have accounts.
const unknownUserHash = bcrypt.hash('no such user', HASH_ROUNDS);

type NewUser = { role: Role; name: string; email: string; password: string };
type Options = { test?: boolean }; // made in test mode: works at once, and only while test mode is on

async function insertUser(db: pg.ClientBase | pg.Pool, input: NewUser, hash: string, { test = false }: Options) {
  // Riders see addresses and restaurants take money, so a person looks at each new one first.
  const status = !test && (input.role === 'rider' || input.role === 'restaurant') ? 'pending' : 'active';
  try {
    const { rows } = await db.query<User>(
      `INSERT INTO users (role, name, email, password_hash, status, is_test)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${USER}`,
      [input.role, input.name, input.email, hash, status, test],
    );
    return rows[0]!;
  } catch (err) {
    // Let the unique constraint decide. Checking first would let two requests both pass.
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) {
      throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function register(input: RegisterInput, options: Options = {}) {
  // Hashing is slow on purpose. Done before the transaction, it doesn't hold one of the few connections.
  const hash = await bcrypt.hash(input.password, HASH_ROUNDS);
  const user = await tx(async (db) => {
    const created = await insertUser(db, input, hash, options);
    if (input.role === 'rider') {
      await db.query('INSERT INTO riders (id) VALUES ($1)', [created.id]);
    }
    if (input.role === 'restaurant') {
      await db.query(
        'INSERT INTO restaurants (id, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4)',
        [created.id, input.lat, input.lng, input.prep_minutes],
      );
    }
    return created;
  });
  return { user, token: signToken(user) };
}

export async function login(email: string, password: string) {
  const { rows } = await pool.query<User & { password_hash: string | null; token_version: number }>(
    `SELECT ${USER}, password_hash, token_version FROM users WHERE email = $1`,
    [email],
  );
  const found = rows[0];
  const matches = await bcrypt.compare(password, found?.password_hash ?? (await unknownUserHash));
  if (!found?.password_hash || !matches) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  const { password_hash: _, token_version, ...user } = found;
  return { user, token: signToken({ ...user, token_version }) };
}

export async function getUser(id: string): Promise<User> {
  const { rows } = await pool.query<User>(`SELECT ${USER} FROM users WHERE id = $1`, [id]);
  if (!rows[0]) throw new ApiError(401, 'UNAUTHENTICATED', 'This account no longer exists');
  return rows[0];
}

/** Makes this one token useless. The person stays logged in on other devices. */
export async function logout(id: string, tokenId: string): Promise<void> {
  await pool.query(
    `INSERT INTO logouts (token_id, user_id, expires_at) VALUES ($1, $2, now() + interval '${TOKEN_HOURS} hours') ON CONFLICT DO NOTHING`,
    [tokenId, id],
  );
  forgetAccess(id);
}

/** Makes every token of this account useless, on all devices. */
export async function logoutEverywhere(id: string): Promise<void> {
  await pool.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [id]);
  forgetAccess(id);
}

async function checkPassword(id: string, password: string): Promise<void> {
  const { rows } = await pool.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [id]);
  if (!rows[0]?.password_hash || !(await bcrypt.compare(password, rows[0].password_hash))) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'The password is wrong');
  }
}

/** Also logs out everywhere, in case someone else knew the old password. Returns a new token. */
export async function changePassword(id: string, current: string, next: string) {
  await checkPassword(id, current);
  const hash = await bcrypt.hash(next, HASH_ROUNDS);
  const changed = await pool.query<User & { token_version: number }>(
    `UPDATE users SET password_hash = $2, token_version = token_version + 1 WHERE id = $1 RETURNING ${USER}, token_version`,
    [id, hash],
  );
  forgetAccess(id);
  const { token_version, ...user } = changed.rows[0]!;
  return { user, token: signToken({ ...user, token_version }) };
}

/**
 * Removes everything personal. The empty account stays, because the orders of others refer to it.
 * Not while something is still going on: someone is cooking, riding, or owes them money.
 */
export async function deleteAccount({ id, role }: AuthUser, password: string): Promise<void> {
  await checkPassword(id, password);
  await tx(async (db) => {
    if (role === 'admin') {
      // Locks every admin, so that the last two can't leave at the same moment, each thinking the other one stays.
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND NOT ${SHARED} ORDER BY id FOR UPDATE`,
      );
      if (!rows.some((other) => other.id !== id)) throw new ApiError(409, 'LAST_ADMIN', 'You are the only admin. Make another one first');
    } else await db.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [id]);
    const { rowCount } = await db.query(
      `SELECT 1 FROM orders
        WHERE (customer_id = $1 OR restaurant_id = $1 OR rider_id = $1)
          AND (status NOT IN ('DELIVERED', 'CANCELLED') OR (customer_id = $1 AND refund_owed > 0)) LIMIT 1`,
      [id],
    );
    if (rowCount) throw new ApiError(409, 'ACCOUNT_BUSY', 'You still have an unfinished order or an open refund');
    await forgetCustomer(db, id);
    await db.query(
      `UPDATE users SET name = 'Deleted account', email = NULL, password_hash = NULL, status = 'blocked',
              token_version = token_version + 1 WHERE id = $1`,
      [id],
    );
  });
  forgetAccess(id);
  if (role === 'rider') await goOffline(id).catch((err: Error) => console.error('Going offline:', err.message));
}

/** For admins: what happened to an account, and who did it. */
export async function addAccountEvent(db: pg.ClientBase, userId: string, type: string, data: object, actorId: string): Promise<void> {
  await db.query('INSERT INTO account_events (user_id, type, data, actor_id) VALUES ($1, $2, $3, $4)', [userId, type, data, actorId]);
}

/** Part of the hourly housekeeping: these tokens have run out by themselves. */
export const forgetOldLogouts = (db: pg.Pool) => db.query('DELETE FROM logouts WHERE expires_at < now()');

/** Sets the password of this account, or with null makes logging in impossible. False if there is no such account. */
export async function setPassword(email: string, role: Role, password: string | null): Promise<boolean> {
  const hash = password && (await bcrypt.hash(password, HASH_ROUNDS));
  const { rows } = await pool.query<{ id: string }>(
    // Without a password, whoever is still logged in is logged out too.
    `UPDATE users SET password_hash = $3::text, token_version = token_version + CASE WHEN $3::text IS NULL THEN 1 ELSE 0 END
      WHERE email = $1 AND role = $2 RETURNING id`,
    [email, role, hash],
  );
  if (rows[0]) forgetAccess(rows[0].id);
  return rows.length === 1;
}

export async function createAdmin(input: { name: string; email: string; password: string }, options: Options = {}) {
  const hash = await bcrypt.hash(input.password, HASH_ROUNDS);
  return insertUser(pool, { ...input, role: 'admin' }, hash, options);
}
