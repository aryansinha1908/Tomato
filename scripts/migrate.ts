import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from '../src/env.js';

// Applies each file in migrations/ once, in name order.
// It is all one transaction: if any file fails, nothing changes.
const dir = new URL('../migrations/', import.meta.url);
const client = new pg.Client({ connectionString: config.DATABASE_URL });

try {
  await client.connect();
  await client.query('BEGIN');
  // If two machines migrate at once, the second waits here.
  await client.query('SELECT pg_advisory_xact_lock(727001)');
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));

  const pending = (await readdir(dir)).filter((f) => f.endsWith('.sql') && !applied.has(f)).sort();
  for (const name of pending) {
    await client.query(await readFile(new URL(name, dir), 'utf8'));
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    console.log(`Applied ${name}`);
  }
  await client.query('COMMIT');
  if (!pending.length) console.log('Database is up to date.');
} catch (err) {
  console.error('Migration failed, nothing was changed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await client.end(); // closing the connection also rolls back an unfinished transaction
}
