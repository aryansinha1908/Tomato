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
