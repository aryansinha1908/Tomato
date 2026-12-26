import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const dir = new URL('../../migrations/', import.meta.url);

/**
 * Applies each file in migrations/ once, in name order, and returns the names applied.
 * It is all one transaction: if any file fails, nothing changes.
 */
export async function migrate(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 0'); // the limit is for the app. This may take longer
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
    }
    await client.query('COMMIT');
    return pending;
  } finally {
    await client.end(); // closing the connection also rolls back an unfinished transaction
  }
}
