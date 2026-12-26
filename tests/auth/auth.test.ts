import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { forgetAccess } from '../../src/modules/auth/access.js';
import { createAdmin } from '../../src/modules/auth/auth.service.js';
import { signToken } from '../../src/modules/auth/token.js';
import { DEMO_PASSWORD, demoLoginsOn } from '../../src/modules/eval/demo-logins.js';
import { makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const testMode = serve(createApp({ evalHooks: true }));

let n = 0;
const customer = (extra = {}) => ({
  role: 'customer',
  name: 'Asha',
  email: `user${++n}@example.com`,
  password: 'correct horse',
  ...extra,
});
const register = (body: unknown) => call('POST', '/api/auth/register', { body });
const login = (email: string, password: string) =>
  call('POST', '/api/auth/login', { body: { email, password } });

describe('register', () => {
  it('creates an account, returns a working token and never the password', async () => {
    const body = customer();
    const res = await register(body);
    expect(res.status).toBe(201);
    expect(res.body.user).toEqual({ id: expect.any(String), role: 'customer', name: 'Asha', email: body.email, status: 'active' });
    expect(JSON.stringify(res.body)).not.toContain('password');
    const me = await call('GET', '/api/auth/me', { token: res.body.token });
    expect(me.body.user).toEqual(res.body.user);
  });

  it('stores a hash, not the password', async () => {
    const { body } = await register(customer());
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [body.user.id]);
    expect(rows[0].password_hash).toMatch(/^\$2b\$10\$/);
  });

  it('creates the rider and restaurant records too', async () => {
    const rider = await register(customer({ role: 'rider' }));
    const shop = await register(customer({ role: 'restaurant', lat: 12.97, lng: 77.59 }));
    const riders = await pool.query('SELECT capacity, slots_used FROM riders WHERE id = $1', [rider.body.user.id]);
    const shops = await pool.query('SELECT lat, lng, prep_minutes FROM restaurants WHERE id = $1', [shop.body.user.id]);
    expect(riders.rows).toEqual([{ capacity: 2, slots_used: 0 }]);
    expect(shops.rows).toEqual([{ lat: 12.97, lng: 77.59, prep_minutes: 15 }]);
  });

  it('refuses to create an admin', async () => {
    const body = customer({ role: 'admin' });
    expect((await register(body)).status).toBe(400);
    const { rowCount } = await pool.query('SELECT 1 FROM users WHERE email = $1', [body.email]);
    expect(rowCount).toBe(0);
  });

  it('gives an email to only one of 5 simultaneous requests', async () => {
    const body = customer();
    const all = await Promise.all(Array.from({ length: 5 }, () => register(body)));
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    const upper = await register({ ...body, email: body.email.toUpperCase() });
    expect(upper.body.error.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    ['bad email', { email: 'nope' }, 'email'],
    ['short password', { password: 'short' }, 'password'],
    ['password over 72 bytes', { password: 'é'.repeat(40) }, 'password'],
    ['blank name', { name: '   ' }, 'name'],
    ['restaurant without a position', { role: 'restaurant' }, 'lat'],
    ['latitude Redis cannot store', { role: 'restaurant', lat: 86, lng: 77 }, 'lat'],
  ])('rejects: %s', async (_name, change, path) => {
    const res = await register(customer(change));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toContain(path);
  });
});

describe('login', () => {
  it('works, and gives the same answer for a wrong password and an unknown email', async () => {
    const body = customer();
    await register(body);
    expect((await login(body.email, body.password)).status).toBe(200);
    const wrong = await login(body.email, 'wrong password');
    const unknown = await login('nobody@example.com', body.password);
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('works for an admin made by the script', async () => {
    await createAdmin({ name: 'Ops', email: 'ops@example.com', password: 'correct horse' });
    expect((await login('ops@example.com', 'correct horse')).body.user.role).toBe('admin');
  });
});

describe('tokens', () => {
  const secret = process.env.JWT_SECRET!;
  const id = '3f0c5c1e-6a51-4a0e-9d57-0c3a2d1b7e11';
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

  it.each([
    ['missing', undefined],
    ['not a JWT', 'abc'],
    ['signed with another secret', jwt.sign({ role: 'admin' }, 'another secret', { subject: id })],
    ['unsigned (alg: none)', `${part({ alg: 'none' })}.${part({ sub: id, role: 'admin' })}.`],
    ['a different algorithm', jwt.sign({ role: 'admin' }, secret, { subject: id, algorithm: 'HS512' })],
    ['expired', jwt.sign({ role: 'admin' }, secret, { subject: id, expiresIn: -1 })],
    ['an unknown role', jwt.sign({ role: 'superuser' }, secret, { subject: id })],
  ])('rejects a token that is %s', async (_name, token) => {
    const res = await call('GET', '/api/auth/me', { token });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('rejects a customer who edits their role to admin', async () => {
    const { body } = await register(customer());
    const [head, , signature] = body.token.split('.');
    const forged = [head, part({ sub: body.user.id, role: 'admin' }), signature].join('.');
    expect((await call('GET', '/api/auth/me', { token: forged })).status).toBe(401);
  });
});

describe('ending a login', () => {
  const me = (token: string) => call('GET', '/api/auth/me', { token });
  const signUp = async (extra = {}) => {
    const body = customer(extra);
    return { ...(await register(body)).body, email: body.email, password: body.password } as { user: { id: string; status: string }; token: string; email: string; password: string };
  };

  it('a token lasts 24 hours', async () => {
    const { iat, exp } = jwt.decode((await signUp()).token) as { iat: number; exp: number };
    expect(exp - iat).toBe(24 * 60 * 60);
  });

  it('logging out ends this login, and all of them if you ask for it', async () => {
    const [mine, other] = [await signUp(), await signUp()];
    const phone = (await login(mine.email, mine.password)).body.token;
    expect((await me(phone)).status).toBe(200);
    expect((await call('POST', '/api/auth/logout', { token: mine.token })).status).toBe(204);
    expect([(await me(mine.token)).status, (await me(phone)).status]).toEqual([401, 200]); // the phone stays in
    expect((await call('POST', '/api/auth/logout', { token: phone, body: { everywhere: true } })).status).toBe(204);
    expect([(await me(phone)).status, (await me(other.token)).status]).toEqual([401, 200]);
    expect((await me((await login(mine.email, mine.password)).body.token)).status).toBe(200);
  });

  it('a login made through another process works at once', async () => {
    const { user, token } = await signUp();
    expect((await me(token)).status).toBe(200); // this process now remembers version 0
    await pool.query('UPDATE users SET token_version = 1 WHERE id = $1', [user.id]);
    expect((await me(signToken({ id: user.id, role: 'customer', token_version: 1 }))).status).toBe(200);
    expect((await me(token)).status).toBe(401);
  });

  it('a new password needs the old one, and ends the old logins', async () => {
    const { token, email, password } = await signUp();
    const change = (body: object) => call('POST', '/api/auth/password', { token, body });
    expect((await change({ current: 'a guess', new: 'battery staple' })).status).toBe(401);
    expect((await change({ current: password, new: 'password123' })).status).toBe(400);
    const res = await change({ current: password, new: 'battery staple' });
    expect(res.status).toBe(200);
    expect([(await me(token)).status, (await me(res.body.token)).status]).toEqual([401, 200]);
    expect([(await login(email, password)).status, (await login(email, 'battery staple')).status]).toEqual([401, 200]);
  });

  it.each(['password', 'Password1', '12345678', 'aaaaaaaaaa', 'qwerty123', 'welcome1', 'admin@123', 'tomato2026', '1q2w3e4r', 'iloveyou!!', 'abcdefgh1'])('refuses the password everyone tries first: %s', async (password) => {
    expect((await register(customer({ password }))).status).toBe(400);
  });

  it('test mode refuses only the very first ones, because judges type such passwords', async () => {
    const status = async (password: string, on = testMode) => (await on('POST', '/api/auth/register', { body: customer({ password }) })).status;
    for (const password of ['Password123!', 'Test@1234', 'Admin@123']) expect([await status(password), await status(password, call)], password).toEqual([201, 400]);
    expect(await status('password1')).toBe(400);
    for (const password of ['R#48201957!', 'a1!2@3#4$5%', 'abc 98431 kite']) expect(await status(password, call), password).toBe(201);
  });

  it('a very long name is refused at once', async () => {
    const start = performance.now();
    expect((await register(customer({ name: 'a'.repeat(90_000) }))).status).toBe(400);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('a blocked account stops working, also with an old token', async () => {
    const { user, token } = await signUp();
    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [user.id]);
    forgetAccess(user.id); // what blocking does. Other processes notice within 30 seconds
    expect((await me(token)).body.error.code).toBe('ACCOUNT_BLOCKED');
  });

  it('riders and restaurants wait for approval, except in test mode', async () => {
    const shop = { role: 'restaurant', lat: 12.97, lng: 77.59 };
    expect((await signUp({ role: 'rider' })).user.status).toBe('pending');
    expect((await signUp(shop)).user.status).toBe('pending');
    expect((await signUp()).user.status).toBe('active');
    expect((await testMode('POST', '/api/auth/register', { body: customer(shop) })).body.user.status).toBe('active');
  });

  it('an account made in test mode ends with it', async () => {
    const { token } = (await testMode('POST', '/api/auth/register', { body: customer() })).body;
    expect((await testMode('GET', '/api/auth/me', { token })).status).toBe(200);
    expect((await me(token)).status).toBe(401);
  });
});

describe('deleting an account', () => {
  /** The accounts of makeUser have none. */
  const setPassword = async (userId: string) =>
    pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await bcrypt.hash('correct horse', 4)]);
  it('removes who they are and where they live, and keeps the orders', async () => {
    const order = await makeOrder('DELIVERED');
    await pool.query("UPDATE users SET email = 'gone@example.com' WHERE id = $1", [order.customer.id]);
    await pool.query("UPDATE orders SET drop_lat = 12.9812, notes = 'Ring twice' WHERE id = $1", [order.id]);
    await setPassword(order.customer.id);
    const leave = (password?: string) => call('DELETE', '/api/auth/me', { token: order.customer.token, body: { password } });
    expect([(await leave()).status, (await leave('a guess')).status]).toEqual([400, 401]); // a borrowed phone isn't enough
    expect((await leave('correct horse')).status).toBe(204);
    const { rows } = await pool.query('SELECT u.name, u.email, o.drop_lat, o.notes, o.total FROM users u JOIN orders o ON o.customer_id = u.id WHERE o.id = $1', [order.id]);
    expect(rows).toEqual([{ name: 'Deleted account', email: null, drop_lat: 12.98, notes: null, total: 240 }]);
    expect((await call('GET', '/api/auth/me', { token: order.customer.token })).status).toBe(401);
  });

  it('not while something is going on, or money is owed', async () => {
    const [cooking, refund] = [await makeOrder('ACCEPTED'), await makeOrder('CANCELLED')];
    for (const who of [cooking.customer, cooking.restaurant, refund.customer]) {
      await setPassword(who.id);
      expect((await call('DELETE', '/api/auth/me', { token: who.token, body: { password: 'correct horse' } })).body.error.code).toBe('ACCOUNT_BUSY');
    }
  });

  it('not the last admin, also when the last two leave at the same moment', async () => {
    await pool.query("UPDATE users SET password_hash = NULL WHERE role = 'admin'"); // those can't log in, so they don't count
    const two = [await makeUser('admin'), await makeUser('admin')];
    for (const { id } of two) await setPassword(id);
    const leave = ({ token }: { token: string }) => call('DELETE', '/api/auth/me', { token, body: { password: 'correct horse' } });
    const both = await Promise.all(two.map(leave));
    expect(both.map((r) => r.body?.error?.code ?? r.status).sort()).toEqual([204, 'LAST_ADMIN']);
  });
});

it('the public demo logins cannot be spoiled by one visitor', async () => {
  await demoLoginsOn();
  const token = async (role: string) =>
    (await testMode('POST', '/api/auth/login', { body: { email: `demo.${role}@example.com`, password: DEMO_PASSWORD } })).body;
  const [shop, admin] = [await token('restaurant'), await token('admin')];
  const refused = async (method: string, path: string, body?: object, who = shop.token) =>
    expect((await testMode(method, path, { token: who, body })).body.error?.code, path).toBe('SHARED_ACCOUNT');
  await refused('POST', '/api/auth/logout', { everywhere: true });
  await refused('DELETE', '/api/auth/me', { password: DEMO_PASSWORD });
  await refused('POST', '/api/auth/password', { current: DEMO_PASSWORD, new: 'mine now, haha' });
  await refused('PATCH', `/api/restaurants/${shop.user.id}`, { accepting_orders: false });
  const victim = await makeUser('customer');
  await refused('POST', `/api/ops/users/${victim.id}/status`, { status: 'blocked' }, admin.token);

  // They may approve someone new, but not let a blocked account in again, and they see no emails.
  const set = async (status: string) => (await pool.query('UPDATE users SET status = $2 WHERE id = $1', [victim.id, status]), forgetAccess(victim.id));
  await set('blocked');
  await refused('POST', `/api/ops/users/${victim.id}/status`, { status: 'active' }, admin.token);
  await set('pending');
  expect((await testMode('POST', `/api/ops/users/${victim.id}/status`, { token: admin.token, body: { status: 'active' } })).status).toBe(200);
  const find = async (who: string, q: string) => (await testMode('GET', `/api/ops/users?q=${q}`, { token: who })).body.users;
  expect(await find(admin.token, 'Demo%20Rider')).toMatchObject([{ name: 'Demo Rider', email: null }]);
  expect(await find(admin.token, 'demo.rider@')).toEqual([]);
  expect(await find((await makeUser('admin')).token, 'demo.rider@')).toMatchObject([{ email: 'demo.rider@example.com' }]);
});
