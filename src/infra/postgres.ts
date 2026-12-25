import pg from 'pg';
import { config } from '../config/index.js';

// A pool keeps a few connections open and shares them, because opening one is slow.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
  query_timeout: 10_000, // a query that hangs fails, instead of holding one of the 10 connections forever
});

// Without this handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('Postgres:', err.message));

// Postgres itself stops a transaction that is slow, waits too long for a lock, or was forgotten. LOCAL means
// "for this transaction only": Neon's connection pooler doesn't accept such settings for a whole connection.
const BEGIN = `BEGIN;
  SET LOCAL statement_timeout = '8s';
  SET LOCAL lock_timeout = '5s';
  SET LOCAL idle_in_transaction_session_timeout = '10s'`;

/** Runs fn in one transaction: everything in it is saved, or nothing is. */
export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  // The pool listens for errors only while it holds the connection. Without this, losing it here would crash
  // the process. The next query fails anyway, so there is nothing more to do.
  const onLost = (err: Error) => console.error('Postgres:', err.message);
  db.on('error', onLost);
  try {
    await db.query(BEGIN);
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {}); // the connection may already be gone
    throw err;
  } finally {
    db.off('error', onLost);
    db.release();
  }
}
