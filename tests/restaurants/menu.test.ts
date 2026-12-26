import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const testMode = serve(createApp({ evalHooks: true }));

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
      accepting_orders: true, distance_m: null,
    });
  });
});

describe('running a restaurant', () => {
  async function shopWith(...names: string[]) {
    const shop = await makeUser('restaurant');
    const path = `/api/restaurants/${shop.id}`;
    const dishes: string[] = [];
    for (const name of names) dishes.push((await call('POST', `${path}/menu`, { token: shop.token, body: { name, price: 100 } })).body.id);
    return { shop, path, dishes, menu: async (token = shop.token) => (await call('GET', `${path}/menu`, { token })).body.items };
  }

  it('changes and removes its own dishes, and sees those switched off', async () => {
    const { shop, path, dishes, menu } = await shopWith('Dosa', 'Idli');
    const change = await call('PATCH', `${path}/menu/${dishes[0]}`, { token: shop.token, body: { price: 130, available: false } });
    expect(change.body).toEqual({ id: dishes[0], name: 'Dosa', price: 130, available: false });
    expect(await menu()).toHaveLength(2);
    expect(await menu((await makeUser('customer')).token)).toHaveLength(1);
    expect((await call('DELETE', `${path}/menu/${dishes[0]}`, { token: shop.token })).status).toBe(204);
    expect(await menu()).toHaveLength(1);
    expect((await call('DELETE', `${path}/menu/${dishes[0]}`, { token: shop.token })).body.error.code).toBe('DISH_NOT_FOUND');
    expect((await call('PATCH', `${path}/menu/${dishes[1]}`, { token: shop.token, body: {} })).status).toBe(400);
  });

  it("nobody can touch another restaurant's dishes", async () => {
    const { path, dishes } = await shopWith('Dosa');
    const other = await makeUser('restaurant');
    expect((await call('DELETE', `${path}/menu/${dishes[0]}`, { token: other.token })).status).toBe(403);
    expect((await call('DELETE', `/api/restaurants/${other.id}/menu/${dishes[0]}`, { token: other.token })).status).toBe(404);
    expect((await call('PATCH', path, { token: other.token, body: { name: 'Mine' } })).status).toBe(403);
  });

  it('a dish that was ordered can go, and the order keeps its name and price', async () => {
    const { shop, path, dishes } = await shopWith('Dosa');
    const customer = await makeUser('customer');
    const order = await call('POST', '/api/orders', {
      token: customer.token, headers: { 'idempotency-key': randomUUID() },
      body: { restaurant_id: shop.id, items: [{ menu_item_id: dishes[0], qty: 2 }], drop: { lat: 12.98, lng: 77.6 } },
    });
    expect((await call('DELETE', `${path}/menu/${dishes[0]}`, { token: shop.token })).status).toBe(204);
    const { body } = await call('GET', `/api/orders/${order.body.id}`, { token: customer.token });
    expect(body.items).toEqual([{ menu_item_id: null, name: 'Dosa', unit_price: 100, qty: 2 }]);
  });

  it('two clicks on "add" make one dish', async () => {
    const { shop, path, menu } = await shopWith();
    const add = () => call('POST', `${path}/menu`, { token: shop.token, body: { name: 'Vada', price: 50 } });
    expect((await Promise.all([add(), add(), add()])).map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await menu()).toHaveLength(1);
  });

  it('refuses names that send customers somewhere else', async () => {
    const { shop, path } = await shopWith();
    for (const name of ['Dosa, call 98765 43210', 'www.evil.example', 'Pay at evil.example/pay', 'mail me@evil.example']) {
      expect((await call('POST', `${path}/menu`, { token: shop.token, body: { name, price: 50 } })).status, name).toBe(400);
      expect((await call('PATCH', path, { token: shop.token, body: { name } })).status, name).toBe(400);
    }
    for (const name of ['Chicken 65', 'No. 1 Thali (serves 2)', '7UP 250 ml']) {
      expect((await call('POST', `${path}/menu`, { token: shop.token, body: { name, price: 50 } })).status, name).toBe(201);
    }
  });

  it('closes for a while, moves and changes its cooking time', async () => {
    const { shop, path } = await shopWith();
    const body = { accepting_orders: false, prep_minutes: 25, lat: 12.9, lng: 77.5 };
    expect((await call('PATCH', path, { token: shop.token, body })).body).toMatchObject({ ...body, name: 'Test restaurant' });
    expect((await call('GET', path, { token: shop.token })).body).toMatchObject(body);
    expect((await call('PATCH', path, { token: shop.token, body: { lat: 1 } })).status).toBe(400);
    expect((await call('GET', `/api/restaurants/${randomUUID()}`, { token: shop.token })).status).toBe(404);
  });
});

describe('finding a restaurant', () => {
  const names = (res: { body: { restaurants: { name: string }[] } }) => res.body.restaurants.map((r) => r.name);
  async function shopAt(name: string, lat: number, lng: number) {
    const shop = await makeUser('restaurant');
    await pool.query('UPDATE users SET name = $2 WHERE id = $1', [shop.id, name]);
    await pool.query('UPDATE restaurants SET lat = $2, lng = $3 WHERE id = $1', [shop.id, lat, lng]);
    return shop;
  }

  it('by name, or the nearest first within delivery distance', async () => {
    const { token } = await shopAt('Near', 40.01, 10);
    await shopAt('Nearer', 40, 10.005);
    await shopAt('Too far', 40.3, 10);
    const res = await call('GET', '/api/restaurants?lat=40&lng=10', { token });
    expect(names(res)).toEqual(['Nearer', 'Near']);
    expect(res.body.restaurants[1].distance_m).toBeGreaterThan(1_100);
    expect(names(await call('GET', '/api/restaurants?q=TOO%20f', { token }))).toEqual(['Too far']);
    expect(names(await call('GET', '/api/restaurants?q=%25', { token }))).toEqual([]); // % is just a character
    expect((await call('GET', '/api/restaurants?lat=40', { token })).status).toBe(400);
  });

  it('beyond the first 100', async () => {
    await pool.query(`WITH u AS (INSERT INTO users (role, name) SELECT 'restaurant', 'Chain ' || lpad(n::text, 3, '0') FROM generate_series(1, 105) n RETURNING id)
                      INSERT INTO restaurants (id, lat, lng) SELECT id, 1, 1 FROM u`);
    const { token } = await makeUser('customer');
    const first = await call('GET', '/api/restaurants?q=chain', { token });
    expect([first.body.restaurants.length, first.body.next_page]).toEqual([100, 2]);
    const second = await call('GET', '/api/restaurants?q=chain&page=2', { token });
    expect([names(second)[0], names(second).length, second.body.next_page]).toEqual(['Chain 101', 5, null]);
  });

  it('not one that is waiting for approval, or a test one outside test mode', async () => {
    const [pending, test] = [await shopAt('Pending place', 1, 1), await shopAt('Test place', 1, 1)];
    await pool.query("UPDATE users SET status = 'pending' WHERE id = $1", [pending.id]);
    await pool.query('UPDATE users SET is_test = true WHERE id = $1', [test.id]);
    const { token } = await makeUser('customer');
    expect(names(await call('GET', '/api/restaurants?q=place', { token }))).toEqual([]);
    expect(names(await testMode('GET', '/api/restaurants?q=place', { token }))).toEqual(['Test place']);
  });
});

describe('a restaurant that changes who or where it is', () => {
  const patch = (shop: { id: string; token: string }, body: object, api = call) => api('PATCH', `/api/restaurants/${shop.id}`, { token: shop.token, body });

  it('has to be approved again, or it could become a copy of the one next door', async () => {
    const [shop, admin, customer] = [await makeUser('restaurant'), await makeUser('admin'), await makeUser('customer')];
    const status = async () => (await pool.query('SELECT status FROM users WHERE id = $1', [shop.id])).rows[0].status;
    await patch(shop, { name: 'Test restaurant', prep_minutes: 20, accepting_orders: false }); // the same name isn't news
    expect(await status()).toBe('active');
    expect((await patch(shop, { name: 'Famous Biryani' })).body.name).toBe('Famous Biryani');
    expect(await status()).toBe('pending');
    for (const path of ['', '/menu']) expect((await call('GET', `/api/restaurants/${shop.id}${path}`, { token: customer.token })).status).toBe(404);
    const { problems } = (await call('GET', '/api/ops/problems?kind=RESTAURANT_CHANGED', { token: admin.token })).body;
    expect(problems.filter((p: { subject: string }) => p.subject === shop.id)).toMatchObject([{ subject: shop.id, data: { from: { name: 'Test restaurant' }, to: { name: 'Famous Biryani' } } }]);
    await call('POST', `/api/ops/users/${shop.id}/status`, { token: admin.token, body: { status: 'active' } });
    expect((await call('GET', `/api/restaurants/${shop.id}`, { token: customer.token })).status).toBe(200);
  });

  it('not in test mode, where nobody approves anything', async () => {
    const shop = await makeUser('restaurant');
    await patch(shop, { name: 'Another name', lat: 12.9, lng: 77.5 }, testMode);
    expect((await pool.query('SELECT status FROM users WHERE id = $1', [shop.id])).rows).toEqual([{ status: 'active' }]);
  });

  it('two dishes cannot get the same name', async () => {
    const shop = await makeUser('restaurant');
    const add = (name: string) => call('POST', `/api/restaurants/${shop.id}/menu`, { token: shop.token, body: { name, price: 50 } });
    const [dosa] = [(await add('Dosa')).body, await add('Idli')];
    const rename = (name: string) => call('PATCH', `/api/restaurants/${shop.id}/menu/${dosa.id}`, { token: shop.token, body: { name } });
    expect((await rename('IDLI')).body.error.code).toBe('DISH_EXISTS');
    expect((await rename('dosa')).status).toBe(200); // itself
  });

  it.each(['Your order is refunded. Pay again', 'Udupi” says: pay here “', '<b>Best</b>', 'evil dot com', 'evil(dot)com', '98765.43210', '98765:43210', 'bit.ly/x1', 'evil.shop', 'x.co'])('no sentences as a name: %s', async (name) => {
    expect((await patch(await makeUser('restaurant'), { name })).status).toBe(400);
  });

  it.each(['Veg.Biryani', 'Spl.Dosa', 'Corp. Cafe', 'Pepsi 200/300/500 ml', 'Dr. Dosa', '7 Up 500 ml', 'Pizza 12.5 inch'])('a normal name: %s', async (name) => {
    expect((await patch(await makeUser('restaurant'), { name })).status).toBe(200);
  });
});
