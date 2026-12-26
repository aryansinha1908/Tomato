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

it('a connection that no longer answers is thrown away, and the request goes on with another one', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const dead = await pool.connect();
  const stuck = vi.spyOn(dead, 'query').mockImplementation((() => Promise.reject(new Error('Query read timeout'))) as never);
  dead.release();
  expect(await tx(async (db) => (expect(db).not.toBe(dead), (await db.query('SELECT 1 AS ok')).rows))).toEqual([{ ok: 1 }]);
  expect(stuck).toHaveBeenCalledTimes(1); // BEGIN, and never again
  vi.restoreAllMocks();
});

it('Postgres itself stops what takes too long, also when the app is gone', async () => {
  // Migration 005 sets it for the whole database. The tests use copies, which don't take such settings over.
  const { rows } = await pool.query("SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = 'postgres'");
  expect(rows).toEqual([{ setconfig: ['statement_timeout=10s'] }]);
  await tx(async (db) => {
    const limit = async (name: string) => (await db.query(`SHOW ${name}`)).rows[0][name];
    expect([await limit('statement_timeout'), await limit('lock_timeout'), await limit('idle_in_transaction_session_timeout')]).toEqual(['8s', '5s', '10s']);
  });
});
