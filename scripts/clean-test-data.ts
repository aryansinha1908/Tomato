import pg from 'pg';
import { config } from '../src/config/index.js';

// npm run clean-test-data             shows how many test accounts and orders there are
// npm run clean-test-data -- --delete deletes them for good. For after judging
//
// Test accounts are those made in test mode: by /api/eval/actors, the playground, the demo logins, and
// everyone who registered while it was on. An order with a real account in it is kept, and so are its people.
const TEST = `
  CREATE TEMP TABLE test_orders ON COMMIT DROP AS
    SELECT o.id FROM orders o
     WHERE (SELECT is_test FROM users WHERE id = o.customer_id) AND (SELECT is_test FROM users WHERE id = o.restaurant_id)
       AND (o.rider_id IS NULL OR (SELECT is_test FROM users WHERE id = o.rider_id))
       AND NOT EXISTS (SELECT 1 FROM offers f JOIN users u ON u.id = f.rider_id WHERE f.order_id = o.id AND NOT u.is_test)
       AND NOT EXISTS (SELECT 1 FROM refunds r JOIN users u ON u.id = r.admin_id WHERE r.order_id = o.id AND NOT u.is_test);
  CREATE TEMP TABLE test_users ON COMMIT DROP AS
    SELECT u.id FROM users u WHERE u.is_test
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE u.id IN (o.customer_id, o.restaurant_id, o.rider_id) AND o.id NOT IN (SELECT id FROM test_orders))
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id = u.id AND f.order_id NOT IN (SELECT id FROM test_orders))
       AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.admin_id = u.id AND r.order_id NOT IN (SELECT id FROM test_orders))
       AND NOT EXISTS (SELECT 1 FROM account_events e JOIN users o ON o.id = e.user_id WHERE e.actor_id = u.id AND NOT o.is_test)`;

const DELETE = `
  UPDATE problems SET resolved_by = NULL WHERE resolved_by IN (SELECT id FROM test_users);
  DELETE FROM problems p WHERE order_id IN (SELECT id FROM test_orders)
     OR (order_id IS NULL AND EXISTS (SELECT 1 FROM test_users u WHERE p.subject = u.id::text OR p.subject LIKE u.id || ' #%'));
  DELETE FROM refunds WHERE order_id IN (SELECT id FROM test_orders);
  DELETE FROM payment_events WHERE order_id IN (SELECT id FROM test_orders);
  DELETE FROM offers WHERE order_id IN (SELECT id FROM test_orders);
  DELETE FROM order_events WHERE order_id IN (SELECT id FROM test_orders);
  DELETE FROM order_items WHERE order_id IN (SELECT id FROM test_orders);
  DELETE FROM orders WHERE id IN (SELECT id FROM test_orders);
  DELETE FROM logouts WHERE user_id IN (SELECT id FROM test_users);
  DELETE FROM account_events WHERE user_id IN (SELECT id FROM test_users);
  DELETE FROM menu_items WHERE restaurant_id IN (SELECT id FROM test_users);
  DELETE FROM riders WHERE id IN (SELECT id FROM test_users);
  DELETE FROM restaurants WHERE id IN (SELECT id FROM test_users);
  DELETE FROM users WHERE id IN (SELECT id FROM test_users)`;

const really = process.argv.includes('--delete');
// Its own connection, without a time limit: the app's gives up after 10 seconds, and this may take longer.
const db = new pg.Client({ connectionString: config.DATABASE_URL });
try {
  await db.connect();
  await db.query(`BEGIN; SET LOCAL statement_timeout = 0; ${TEST}`);
  const { rows } = await db.query<{ users: number; orders: number }>(
    'SELECT (SELECT count(*)::int FROM test_users) AS users, (SELECT count(*)::int FROM test_orders) AS orders',
  );
  if (really) await db.query(DELETE);
  await db.query('COMMIT');
  const { users, orders } = rows[0]!;
  console.log(`${users} test accounts and ${orders} test orders${really ? ' deleted' : '. Delete them with: npm run clean-test-data -- --delete'}`);
} catch (err) {
  console.error('Nothing was deleted:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.end(); // also rolls back whatever isn't committed
}
