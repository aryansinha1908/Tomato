import bcrypt from 'bcrypt';
import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import type { RegisterInput, Role, User } from './auth.schema.js';
import { signToken } from './token.js';

const HASH_ROUNDS = 10;
const UNIQUE_VIOLATION = '23505';

// Compared against when the email is unknown, so both failures take the same time.
// Otherwise a fast answer would reveal which emails have accounts.
const unknownUserHash = bcrypt.hash('no such user', HASH_ROUNDS);

async function insertUser(
  db: pg.ClientBase | pg.Pool,
  input: { role: Role; name: string; email: string; password: string },
): Promise<User> {
  const hash = await bcrypt.hash(input.password, HASH_ROUNDS);
  try {
    const { rows } = await db.query<User>(
      `INSERT INTO users (role, name, email, password_hash)
       VALUES ($1, $2, $3, $4) RETURNING id, role, name, email`,
      [input.role, input.name, input.email, hash],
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

export async function register(input: RegisterInput) {
  const user = await tx(async (db) => {
    const created = await insertUser(db, input);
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
  const { rows } = await pool.query<User & { password_hash: string | null }>(
    'SELECT id, role, name, email, password_hash FROM users WHERE email = $1',
    [email],
  );
  const found = rows[0];
  const matches = await bcrypt.compare(password, found?.password_hash ?? (await unknownUserHash));
  if (!found?.password_hash || !matches) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  }
  const { password_hash: _, ...user } = found;
  return { user, token: signToken(user) };
}

export async function getUser(id: string): Promise<User> {
  const { rows } = await pool.query<User>('SELECT id, role, name, email FROM users WHERE id = $1', [id]);
  if (!rows[0]) throw new ApiError(401, 'UNAUTHENTICATED', 'This account no longer exists');
  return rows[0];
}

/** Sets the password of this account, or with null makes logging in impossible. False if there is no such account. */
export async function setPassword(email: string, role: Role, password: string | null): Promise<boolean> {
  const hash = password && (await bcrypt.hash(password, HASH_ROUNDS));
  const { rowCount } = await pool.query('UPDATE users SET password_hash = $3 WHERE email = $1 AND role = $2', [email, role, hash]);
  return rowCount === 1;
}

export function createAdmin(input: { name: string; email: string; password: string }) {
  return insertUser(pool, { ...input, role: 'admin' });
}
