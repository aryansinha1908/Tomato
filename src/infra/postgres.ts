import pg from 'pg';
import { config } from '../config/index.js';
import { isOutage } from './outage.js';

// A pool keeps a few connections open and shares them, because opening one is slow.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
  keepAlive: true,
  // A query that hangs fails, instead of holding one of the 10 connections forever. Postgres itself stops after
  // 10 seconds (see migration 005), so this is for connections that died without a sign.
  query_timeout: 11_000,
});

// Without this handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('Postgres:', err.message));

// Postgres itself stops a transaction that is slow, waits too long for a lock, or was forgotten. LOCAL means
// "for this transaction only": Neon's connection pooler doesn't accept such settings for a whole connection.
const BEGIN = `BEGIN;
  SET LOCAL statement_timeout = '8s';
  SET LOCAL lock_timeout = '5s';
  SET LOCAL idle_in_transaction_session_timeout = '10s'`;

const BEGIN_MS = 3_000;
const onLost = (err: Error) => console.error('Postgres:', err.message);

/**
 * Takes a connection and starts a transaction on it. A connection can die without a sign, for example when a
 * network device forgets it. Then BEGIN gets no answer, so we throw that connection away and try the next one.
 */
async function begin(attempt = 1): Promise<pg.PoolClient> {
  const db = await pool.connect();
  // The pool listens for errors only while it holds the connection. Without this, losing it here would crash
  // the process. The next query fails anyway, so there is nothing more to do.
  db.on('error', onLost);
  try {
    await db.query({ text: BEGIN, query_timeout: BEGIN_MS } as pg.QueryConfig);
    return db;
  } catch (err) {
    giveBack(db, true);
    if (attempt >= 3) throw err;
    return begin(attempt + 1);
  }
}

/** A broken connection is closed. The next request would only wait for it in vain. */
function giveBack(db: pg.PoolClient, broken: boolean): void {
  db.off('error', onLost);
  db.release(broken);
}

/** Runs fn in one transaction: everything in it is saved, or nothing is. */
export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await begin();
  let broken = false;
  try {
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    // A query without an answer means that there won't be one to ROLLBACK either.
    broken = isOutage(err) && !(err as { code?: string }).code;
    if (!broken) await db.query('ROLLBACK').catch(() => (broken = true));
    throw err;
  } finally {
    giveBack(db, broken);
  }
}
