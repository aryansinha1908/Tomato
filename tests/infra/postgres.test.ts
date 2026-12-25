import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { pool, tx } from '../../src/infra/postgres.js';

it('losing the connection in the middle of a transaction fails only that transaction', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const lost = tx(async (db) => {
    const { rows } = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await pool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
    await sleep(200); // the connection breaks while no query is running
    await db.query('SELECT 1');
  });
  await expect(lost).rejects.toThrow();
  expect(logged).toHaveBeenCalled();
  expect(await tx(async (db) => (await db.query('SELECT 1 AS ok')).rows)).toEqual([{ ok: 1 }]);
});
