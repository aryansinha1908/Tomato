import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { redis } from '../../src/infra/redis.js';
import { dispatchWhenReady, QUEUE } from '../../src/modules/dispatch/dispatch.queue.js';
import { sweepOnce, workerIsSweeping } from '../../src/modules/dispatch/sweep.turns.js';
import { startSweeper } from '../../src/worker/sweeper.js';
import { expectConsistent, reset, riderAt } from '../helpers/dispatch.js';
import { type Actor, eventTypes, makeMenuItem, makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false, backupSweep: true }));
const secondCall = serve(createApp({ evalHooks: false, backupSweep: true })); // another process
const ask = (rider: Actor) => call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
const askUntilOffered = (rider: Actor) =>
  expect.poll(async () => (await ask(rider)).body.offers, { timeout: 5_000, interval: 50 }).toHaveLength(1);

/** READY for 5 seconds, and its dispatch job got lost. */
async function forgottenOrder() {
  const order = await makeOrder('READY');
  await pool.query("UPDATE orders SET ready_at = now() - interval '5 seconds' WHERE id = $1", [order.id]);
  return order;
}

beforeEach(reset);
afterEach(async () => {
  vi.restoreAllMocks();
  await expectConsistent();
});

it('the worker rests after a quiet time, and a job wakes it', async () => {
  await riderAt(1);
  const sweeper = startSweeper({ intervalMs: 20, restAfterMs: 500 });
  try {
    const first = await forgottenOrder();
    await expect.poll(() => eventTypes(first.id), { interval: 20 }).toEqual(['OFFER_SENT']);
    expect(await redis.get('sweep:by')).toBe('worker');

    await sleep(700);
    const working = vi.spyOn(pool, 'query');
    await sleep(100);
    expect(working, 'it stays awake while an order still needs a rider').toHaveBeenCalled();
    working.mockRestore();
    await call('POST', `/api/orders/${first.id}/status`, { token: first.admin.token, body: { status: 'CANCELLED' } });

    await sleep(700);
    const queries = vi.spyOn(pool, 'query');
    await sleep(300);
    expect(queries, 'a resting worker lets the database sleep').not.toHaveBeenCalled();
    queries.mockRestore();

    const second = await forgottenOrder();
    await sleep(200);
    expect(await eventTypes(second.id)).toEqual([]);
    sweeper.wake();
    await expect.poll(() => eventTypes(second.id), { interval: 20 }).toEqual(['OFFER_SENT']);
  } finally {
    await sweeper.stop();
  }
});

describe('when no worker is sweeping', () => {
  it('riders asking for offers get them, and an ignored offer moves on', async () => {
    const [near, far] = [await riderAt(1), await riderAt(2)];
    const order = await forgottenOrder();
    await askUntilOffered(near);
    await pool.query("UPDATE offers SET expires_at = clock_timestamp() - interval '2 seconds'");
    await askUntilOffered(far);
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT', 'OFFER_EXPIRED', 'OFFER_SENT']);
  });

  it('the API takes over only when the sign of life from the worker has run out', async () => {
    const rider = await riderAt(1);
    await forgottenOrder();
    await workerIsSweeping();
    for (let i = 0; i < 15; i++) {
      expect((await ask(rider)).body.offers).toEqual([]);
      await sleep(100);
    }
    expect(await redis.pttl('sweep:by')).toBeGreaterThan(20_000); // asking didn't shorten or renew it
    await redis.del('sweep:by');
    await askUntilOffered(rider);
  });

  it('/health tells the truth about the time before it was called, and then helps', async () => {
    const order = await makeOrder('READY');
    await pool.query("UPDATE orders SET ready_at = now() - interval '20 minutes' WHERE id = $1", [order.id]);
    await sleep(1_100); // the API sweeps at most once a second
    await redis.del('sweep:by', 'sweep:done');
    expect((await secondCall('GET', '/health')).body.dispatch).toBe('stalled');
    await expect.poll(() => redis.exists('sweep:done')).toBe(1);
    expect((await call('GET', '/health')).body.dispatch).toBe('ok'); // someone did, a moment ago
    await pool.query("UPDATE orders SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1", [order.id]);
  });

  it('a failing backup never fails the request', async () => {
    const rider = await riderAt(1);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(redis, 'set').mockRejectedValue(new Error('Redis is down'));
    await sleep(1_000); // the backup's next turn
    expect((await ask(rider)).status).toBe(200);
    await expect.poll(() => logged.mock.calls.flat()).toContain('Redis is down');
  });
});

it('the worker does not rest while a rider carries an order', async () => {
  const order = await makeOrder('PICKED_UP');
  const sweeper = startSweeper({ intervalMs: 20, restAfterMs: 50 });
  await sleep(300);
  const working = vi.spyOn(pool, 'query');
  await sleep(100);
  expect(working).toHaveBeenCalled();
  working.mockRestore();
  await call('POST', `/api/orders/${order.id}/status`, { token: order.rider.token, body: { status: 'DELIVERED' } });
  await sleep(300);
  const resting = vi.spyOn(pool, 'query');
  await sleep(200);
  expect(resting).not.toHaveBeenCalled();
  resting.mockRestore();
  await sweeper.stop();
});

it('a resting worker still looks now and then, in case the message about an order got lost', async () => {
  const sweeper = startSweeper({ intervalMs: 20, restAfterMs: 50, lookMs: 400 });
  await sleep(200);
  await riderAt(1);
  const order = await forgottenOrder();
  await expect.poll(() => eventTypes(order.id), { interval: 20 }).toEqual(['OFFER_SENT']);
  await sweeper.stop();
});

it('a new order wakes the worker up', async () => {
  const stop = dispatchWhenReady(); // what the API does when it starts
  const [customer, shop] = [await makeUser('customer'), await makeUser('restaurant')];
  const dosa = await makeMenuItem(shop.id, 120);
  const { status } = await call('POST', '/api/orders', {
    token: customer.token, headers: { 'idempotency-key': 'a' },
    body: { restaurant_id: shop.id, items: [{ menu_item_id: dosa }], drop: { lat: 12.98, lng: 77.6 } },
  });
  expect(status).toBe(201);
  const names = async () => {
    const ids = await redis.lrange(`bull:${QUEUE}:wait`, 0, -1);
    return Promise.all(ids.map((id) => redis.hget(`bull:${QUEUE}:${id}`, 'name')));
  };
  await expect.poll(names).toContain('wake');
  stop();
});

it('the sweep also drops the positions of riders who went silent', async () => {
  const rider = await riderAt(1);
  expect(await redis.zscore('riders:geo', rider.id)).not.toBeNull();
  const later = Date.now() + 61_000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  await sweepOnce();
  expect(await redis.zscore('riders:geo', rider.id)).toBeNull();
});

it('the housekeeping really runs: old addresses, unused test accounts and wrong slot counters', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const old = await makeOrder('DELIVERED');
  await pool.query("UPDATE orders SET drop_lat = 12.9812, placed_at = now() - interval '31 days' WHERE id = $1", [old.id]);
  const unused = await makeUser('customer');
  await pool.query("UPDATE users SET is_test = true, created_at = now() - interval '26 hours' WHERE id = $1", [unused.id]);
  const rider = await makeUser('rider');
  await pool.query('UPDATE riders SET slots_used = 1 WHERE id = $1', [rider.id]);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60_000); // last in this file: the timers now think it is that late
  await sweepOnce();
  expect((await pool.query('SELECT drop_lat FROM orders WHERE id = $1', [old.id])).rows).toEqual([{ drop_lat: 12.98 }]);
  expect((await pool.query('SELECT 1 FROM users WHERE id = $1', [unused.id])).rowCount).toBe(0);
  expect((await pool.query('SELECT slots_used FROM riders WHERE id = $1', [rider.id])).rows).toEqual([{ slots_used: 0 }]);
});
