import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { serve } from '../helpers/server.js';

const near = { lat: 12.9716, lng: 77.5946 };
const request = { riders: 100, restaurants: 3, customers: 5, near, rider_capacity: 2 };

describe('POST /api/eval/actors, turned on', () => {
  const call = serve(createApp({ evalHooks: true }));
  const create = (body: unknown) => call('POST', '/api/eval/actors', { body });

  it('returns exactly the shape in the brief', async () => {
    const { status, body } = await create(request);
    const actor = { id: expect.any(String), token: expect.any(String) };
    expect(status).toBe(201);
    expect(body).toEqual({
      riders: Array(100).fill({ ...actor, capacity: 2 }),
      restaurants: Array(3).fill(actor),
      customers: Array(5).fill(actor),
    });
    const ids = [...body.riders, ...body.restaurants, ...body.customers].map((a) => a.id);
    expect(new Set(ids).size).toBe(108);
  });

  it('gives each actor a token for the right user and role', async () => {
    const { body } = await create({ ...request, riders: 1 });
    for (const [list, role] of [['riders', 'rider'], ['restaurants', 'restaurant'], ['customers', 'customer']]) {
      const { id, token } = body[list!][0];
      const me = await call('GET', '/api/auth/me', { token });
      expect(me.body.user).toMatchObject({ id, role });
    }
  });

  it('puts restaurants exactly at `near` and saves the capacity', async () => {
    const { body } = await create({ ...request, riders: 1, restaurants: 1, rider_capacity: 5 });
    const shop = await pool.query('SELECT lat, lng FROM restaurants WHERE id = $1', [body.restaurants[0].id]);
    const rider = await pool.query('SELECT capacity FROM riders WHERE id = $1', [body.riders[0].id]);
    expect(shop.rows).toEqual([near]);
    expect(rider.rows).toEqual([{ capacity: 5 }]);
  });

  it.each([
    ['too many', { riders: 1_001 }],
    ['negative', { customers: -1 }],
    ['no position', { near: undefined }],
    ['zero capacity', { rider_capacity: 0 }],
  ])('rejects: %s', async (_name, change) => {
    expect((await create({ ...request, ...change })).status).toBe(400);
  });
});

describe('the eval hook, turned off', () => {
  const call = serve(createApp({ evalHooks: false }));

  it('does not exist, in the API or the docs', async () => {
    expect((await call('POST', '/api/eval/actors', { body: request })).status).toBe(404);
    expect((await call('GET', '/openapi.json')).body.paths).not.toHaveProperty('/api/eval/actors');
  });
});
