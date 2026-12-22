import pg from 'pg';
import { config } from '../config/index.js';

// A pool keeps a few connections open and shares them, because opening one is slow.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
});

// Without this handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('Postgres:', err.message));

/** Runs fn in one transaction: everything in it is saved, or nothing is. */
export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {}); // the connection may already be gone
    throw err;
  } finally {
    db.release();
  }
}
