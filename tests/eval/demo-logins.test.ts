import { expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { DEMO_PASSWORD, demoLoginsOff, demoLoginsOn } from '../../src/modules/eval/demo-logins.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: true }));
const login = (email: string) => call('POST', '/api/auth/login', { body: { email, password: DEMO_PASSWORD } });

it('gives every role a login that can be switched off and on again', async () => {
  const logins = await demoLoginsOn();
  expect(logins.map((l) => l.role)).toEqual(['customer', 'restaurant', 'rider', 'admin']);
  for (const { role, email } of logins) {
    const res = await login(email);
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe(role);
  }

  // The customer has something to order, and the admin can see late orders.
  const [customer, , , admin] = await Promise.all(logins.map(async (l) => (await login(l.email)).body.token));
  const shop = (await call('GET', '/api/restaurants', { token: customer })).body.restaurants.find((r: { name: string }) => r.name === 'Demo Kitchen');
  expect((await call('GET', `/api/restaurants/${shop.id}/menu`, { token: customer })).body.items).toHaveLength(2);
  expect((await call('GET', '/api/ops/late-orders', { token: admin })).status).toBe(200);

  await demoLoginsOff();
  for (const { email } of logins) expect((await login(email)).status).toBe(401);
  expect((await call('GET', '/api/auth/me', { token: customer })).status).toBe(401); // also whoever is still logged in

  await demoLoginsOn(); // the same accounts again, not new ones
  const again = await login(logins[0]!.email);
  expect((await call('GET', `/api/restaurants/${shop.id}/menu`, { token: again.body.token })).body.items).toHaveLength(2);
});

it('never turns an account someone else registered into a demo login', async () => {
  await demoLoginsOff();
  const { pool } = await import('../../src/infra/postgres.js');
  await pool.query("UPDATE users SET email = 'old.admin@example.com' WHERE email = 'demo.admin@example.com'");
  const squatter = { role: 'customer', name: 'X', email: 'demo.admin@example.com', password: 'my own password' };
  expect((await call('POST', '/api/auth/register', { body: squatter })).status).toBe(201);
  await expect(demoLoginsOn()).rejects.toThrow('already exists');
  expect((await login('demo.admin@example.com')).status).toBe(401);
});

it('the next visitor finds the demo logins as they should be', async () => {
  const { pool } = await import('../../src/infra/postgres.js');
  await pool.query("DELETE FROM users WHERE email = 'demo.admin@example.com' AND role = 'customer'"); // from the test above
  await pool.query("UPDATE users SET email = 'demo.admin@example.com' WHERE email = 'old.admin@example.com'");
  await demoLoginsOn();
  const session = async (role: string) => (await login(`demo.${role}@example.com`)).body as { user: { id: string }; token: string };
  const [rider, shop, customer, admin] = [await session('rider'), await session('restaurant'), await session('customer'), await session('admin')];

  // One visitor takes two orders and leaves.
  const { makeOrder } = await import('../helpers/fixtures.js');
  const left = [await makeOrder('READY', { offer: 'ACCEPTED' }), await makeOrder('PICKED_UP')];
  const ids = left.map((o) => o.id);
  await pool.query("UPDATE orders SET rider_id = $2, assigned_at = now() - interval '11 minutes' WHERE id = ANY($1::uuid[])", [ids, rider.user.id]);
  await pool.query('UPDATE offers SET rider_id = $2 WHERE order_id = ANY($1::uuid[])', [ids, rider.user.id]);
  await pool.query('UPDATE riders SET slots_used = 2 WHERE id = $1', [rider.user.id]);
  await session('rider'); // the same visitor, who only logs in again
  expect((await pool.query('SELECT status FROM orders WHERE id = ANY($1::uuid[]) ORDER BY status', [ids])).rows).toEqual([{ status: 'READY' }, { status: 'PICKED_UP' }]);
  await pool.query("UPDATE orders SET assigned_at = now() - interval '31 minutes' WHERE id = ANY($1::uuid[])", [ids]);
  await session('rider');
  expect((await pool.query('SELECT status FROM orders WHERE id = ANY($1::uuid[])', [ids])).rows).toEqual([{ status: 'CANCELLED' }, { status: 'CANCELLED' }]);
  expect((await pool.query('SELECT slots_used FROM riders WHERE id = $1', [rider.user.id])).rows).toEqual([{ slots_used: 0 }]);

  // And fills the menu.
  const path = `/api/restaurants/${shop.user.id}/menu`;
  const added = (await call('POST', path, { token: shop.token, body: { name: 'Junk', price: 1 } })).body;
  await pool.query("UPDATE menu_items SET created_at = now() - interval '2 hours' WHERE restaurant_id = $1", [shop.user.id]);
  await session('restaurant');
  const { items } = (await call('GET', path, { token: shop.token })).body;
  expect(items.map((i: { name: string }) => i.name)).toEqual(['Filter coffee', 'Masala dosa']);
  expect(items).not.toContainEqual(added);
  expect((await call('DELETE', `${path}/${items[0].id}`, { token: shop.token })).body.error.code).toBe('SHARED_ACCOUNT');

  // The whole world is this admin, so they don't see where people live.
  const placed = await call('POST', '/api/orders', {
    token: customer.token, headers: { 'idempotency-key': 'demo' },
    body: { restaurant_id: shop.user.id, items: [{ menu_item_id: items[0].id }], drop: { lat: 12.9812, lng: 77.6034 }, address: 'Flat 4B', notes: 'Ring twice' },
  });
  expect(placed.status).toBe(201);
  const seen = (await call('GET', `/api/orders/${placed.body.id}`, { token: admin.token })).body;
  expect(seen).toMatchObject({ drop: { lat: 12.98, lng: 77.6 }, address: null, notes: null });
});
