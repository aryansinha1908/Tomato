import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { expect, it } from 'vitest';

const dir = new URL('../../migrations/', import.meta.url);

it('every migration also works on a database that is already in use', async () => {
  const [db, other] = [1, 2].map(() => new pg.Client({ connectionString: process.env.DATABASE_URL })) as [pg.Client, pg.Client];
  await db.connect();
  try {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    const run = async (name: string) => void (await db.query(await readFile(new URL(name, dir), 'utf8')));
    const [first, ...rest] = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    await run(first!);
    // A shop with two dishes, and a paid order of both that was cancelled.
    await db.query(`
      INSERT INTO users (id, role, name, email) VALUES
        ('00000000-0000-4000-8000-000000000001', 'customer', 'Asha', 'asha@real.example'),
        ('00000000-0000-4000-8000-000000000002', 'restaurant', 'Test restaurant 1', NULL);
      INSERT INTO restaurants (id, lat, lng) VALUES ('00000000-0000-4000-8000-000000000002', 12.97, 77.59);
      INSERT INTO menu_items (id, restaurant_id, name, price) VALUES
        ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-000000000002', 'Dosa', 100),
        ('00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-000000000002', 'Idli', 40);
      INSERT INTO orders (id, customer_id, restaurant_id, status, total, drop_lat, drop_lng, idempotency_key, request_hash, paid_at)
        VALUES ('00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'CANCELLED', 140, 12.98, 77.6, 'k', 'h', now());
      INSERT INTO order_items (order_id, menu_item_id, name, unit_price, qty)
        SELECT '00000000-0000-4000-8000-0000000000aa', id, name, price, 1 FROM menu_items;
      INSERT INTO payment_events (id, type, order_id, amount) VALUES ('evt_1', 'payment.succeeded', '00000000-0000-4000-8000-0000000000aa', 140);`);
    await db.query('BEGIN'); // as migrate() does
    for (const name of rest) if (name < '005') await run(name);
    await db.query('COMMIT; BEGIN');

    // Someone places an order with the old code at this very moment: it has read the menu, but not saved the order.
    await other.connect();
    await other.query('BEGIN; SELECT * FROM menu_items');
    const migrating = Promise.all(rest.filter((name) => name >= '005').map(run));
    await sleep(300);
    await other.query(`INSERT INTO orders (customer_id, restaurant_id, total, drop_lat, drop_lng, idempotency_key, request_hash)
      SELECT customer_id, restaurant_id, 100, 12.98, 77.6, 'k2', 'h' FROM orders; COMMIT`);
    await migrating;
    await db.query('COMMIT');
    expect((await db.query('SELECT pickup_lat, prep_minutes FROM orders')).rows).toEqual(Array(2).fill({ pickup_lat: 12.97, prep_minutes: 15 }));

    expect((await db.query('SELECT line_no, name FROM order_items ORDER BY line_no')).rows).toEqual([{ line_no: 1, name: 'Dosa' }, { line_no: 2, name: 'Idli' }]);
    expect((await db.query("SELECT refund_owed, refunded FROM orders WHERE idempotency_key = 'k'")).rows).toEqual([{ refund_owed: 140, refunded: 0 }]);
    expect((await db.query('SELECT name, status, is_test FROM users ORDER BY id')).rows).toEqual([
      { name: 'Asha', status: 'active', is_test: false }, { name: 'Test restaurant 1', status: 'active', is_test: true },
    ]);
  } finally {
    await db.end();
    await other.end();
  }
});
