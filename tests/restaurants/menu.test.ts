import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));

describe('menus', () => {
  it('a restaurant adds items to its own menu, and customers see the available ones', async () => {
    const shop = await makeUser('restaurant');
    const add = (body: unknown) => call('POST', `/api/restaurants/${shop.id}/menu`, { token: shop.token, body });
    const dosa = await add({ name: 'Dosa', price: 120 });
    expect(dosa.status).toBe(201);
    expect(dosa.body).toEqual({ id: expect.any(String), name: 'Dosa', price: 120, available: true });
    await add({ name: 'Idli', price: 60, available: false });

    const customer = await makeUser('customer');
    const menu = await call('GET', `/api/restaurants/${shop.id}/menu`, { token: customer.token });
    expect(menu.body.items).toEqual([dosa.body]);
  });

  it("nobody else can change a restaurant's menu", async () => {
    const shop = await makeUser('restaurant');
    const body = { name: 'Dosa', price: 120 };
    for (const role of ['restaurant', 'customer'] as const) {
      const res = await call('POST', `/api/restaurants/${shop.id}/menu`, { token: (await makeUser(role)).token, body });
      expect(res.status).toBe(403);
    }
  });

  it('rejects bad prices, and an empty or unknown menu answers sensibly', async () => {
    const shop = await makeUser('restaurant');
    for (const price of [-1, 1.5, 100_001]) {
      const res = await call('POST', `/api/restaurants/${shop.id}/menu`, { token: shop.token, body: { name: 'X', price } });
      expect(res.status).toBe(400);
    }
    expect((await call('GET', `/api/restaurants/${shop.id}/menu`, { token: shop.token })).body).toEqual({ items: [] });
    expect((await call('GET', `/api/restaurants/${randomUUID()}/menu`, { token: shop.token })).status).toBe(404);
  });

  it('lists restaurants with their position', async () => {
    const shop = await makeUser('restaurant');
    const res = await call('GET', '/api/restaurants', { token: shop.token });
    expect(res.status).toBe(200);
    expect(res.body.restaurants.length).toBeGreaterThan(0);
    expect(res.body.restaurants[0]).toEqual({
      id: expect.any(String), name: expect.any(String), lat: expect.any(Number), lng: expect.any(Number), prep_minutes: 15,
    });
  });
});
