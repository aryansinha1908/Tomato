import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { pool } from '../../src/infra/postgres.js';
import { makeMenuItem, makeOrder, makeUser } from '../helpers/fixtures.js';

const clean = async (...args: string[]) =>
  (await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/clean-test-data.ts', ...args])).stdout;
const count = async (table: string) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

it('deletes test accounts with their orders, and nothing that a real account is part of', async () => {
  const [test, mixed] = [await makeOrder('DELIVERED'), await makeOrder('DELIVERED')];
  await makeMenuItem(test.restaurant.id, 100);
  await pool.query("INSERT INTO problems (kind, subject, order_id) VALUES ('CUSTOMER_REPORT', 'x', $1)", [test.id]);
  await pool.query('UPDATE users SET is_test = true');
  await pool.query('UPDATE users SET is_test = false WHERE id = $1', [mixed.customer.id]);
  const real = await makeUser('customer');

  expect(await clean()).toContain('and 1 test orders. Delete them with');
  expect([await count('orders'), await count('users')]).toEqual([2, 9]); // only counted

  expect(await clean('--delete')).toContain('and 1 test orders deleted');
  expect((await pool.query('SELECT id FROM orders')).rows).toEqual([{ id: mixed.id }]);
  const left = (await pool.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id);
  expect(left.sort()).toEqual([mixed.customer.id, mixed.restaurant.id, mixed.rider.id, real.id].sort());
  expect([await count('menu_items'), await count('problems')]).toEqual([0, 0]);
}, 20_000);
