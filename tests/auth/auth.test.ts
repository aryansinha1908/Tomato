import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { createAdmin } from '../../src/modules/auth/auth.service.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));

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
    expect(res.body.user).toEqual({ id: expect.any(String), role: 'customer', name: 'Asha', email: body.email });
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
