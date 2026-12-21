import pg from 'pg';
import { config } from './env.js';

// A pool keeps a few connections open and shares them, because opening one is slow.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
});

// Without this handler, a dropped idle connection would crash the process.
pool.on('error', (err) => console.error('Postgres:', err.message));
