import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { dispatchWhenReady, enqueueDispatch } from '../../src/modules/dispatch/dispatch.queue.js';
import { expectConsistent, reset, riderAt, startWorker, stopWorker } from '../helpers/dispatch.js';
import { type Actor, makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

// Real worker processes, a real queue and a real API, with offers that last 300 ms.
const OFFER_TTL_MS = vi.hoisted(() => Number((process.env.OFFER_TTL_MS = '300')));

const call = serve(createApp({ evalHooks: false, dispatch: { backupSweep: true } }));
dispatchWhenReady();

// These riders send no positions on their way, so each delivery alerts the admins. Not worth 600 lines here.
const logError = console.error;
vi.spyOn(console, 'error').mockImplementation((...line) => void (line[0] === 'ALERT:' || logError(...line)));

let workers: ChildProcess[] = [];
beforeEach(reset);
afterEach(async () => {
  await Promise.all(workers.map((w) => stopWorker(w, 'SIGKILL')));
  workers = [];
});

const offersOf = async (rider: Actor): Promise<{ offer_id: string; order_id: string }[]> =>
  (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
const move = (orderId: string, actor: Actor, status: string) =>
  call('POST', `/api/orders/${orderId}/status`, { token: actor.token, body: { status } });

it('READY reaches the nearest rider, moves on when ignored, and the worker stops cleanly', async () => {
  workers = [await startWorker()];
  const [near, far] = [await riderAt(1), await riderAt(2)];
  const order = await makeOrder('ACCEPTED');
  expect((await move(order.id, order.restaurant, 'READY')).status).toBe(200);
  await expect.poll(() => offersOf(near), { timeout: 2_000, interval: 20 }).toHaveLength(1);
  await expect.poll(() => offersOf(far), { timeout: 3_000, interval: 20 }).toHaveLength(1);
  expect(await stopWorker(workers[0]!, 'SIGTERM')).toBe(0);
});

// 300 orders, 100 riders with 2 slots. Each order must be delivered once.
it.each([
  { name: '2 workers that crash and restart', startWith: 2, changeAfter: 100 },
  { name: 'no worker, so the API does its job, until 2 workers come back', startWith: 0, changeAfter: 200 },
])('300 orders at once, with $name', async ({ startWith, changeAfter }) => {
  const RIDERS = 100;
  const ORDERS = 300;
  workers = await Promise.all(Array.from({ length: startWith }, startWorker));
  const riders = await Promise.all(Array.from({ length: RIDERS }, (_, i) => riderAt(0.1 + (i / RIDERS) * 2.5)));

  // All READY at the same moment, spread over 3 restaurants.
  const customer = await makeUser('customer');
  const shops = await Promise.all([1, 2, 3].map(() => makeUser('restaurant')));
  const { rows: orders } = await pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, status, total, drop_lat, drop_lng, idempotency_key,
                         request_hash, paid_at, accepted_at, ready_at)
     SELECT $1, ($2::uuid[])[1 + n % 3], 'READY', 100, 12.98, 77.6, 'race-' || n, 'race', now(), now(), now()
       FROM generate_series(1, $3::int) n RETURNING id`,
    [customer.id, shops.map((s) => s.id), ORDERS],
  );
  await Promise.all(orders.flatMap(({ id }) => [1, 2, 3].map(() => enqueueDispatch(id)))); // every job three times

  const winners = new Map<string, Set<string>>(); // order -> riders told "it's yours"
  const seen = new Set<string>();
  const outcomes = { accepted: 0, late: 0, ignored: 0 };
  let delivered = 0;

  async function answer(rider: Actor, offer: { offer_id: string; order_id: string }) {
    const mood = Math.random();
    if (mood < 0.2) return void outcomes.ignored++;
    // Some answers are aimed at the deadline, to land on both sides of it.
    if (mood < 0.5) await sleep(OFFER_TTL_MS - 60 + Math.random() * 60);
    const path = `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`;
    const both = await Promise.all([1, 2].map(() => call('POST', path, { token: rider.token }))); // sent twice
    if (!both.some((r) => r.status === 200)) {
      expect(both.map((r) => r.body.error.code)).toEqual(['OFFER_EXPIRED', 'OFFER_EXPIRED']);
      return void outcomes.late++;
    }
    outcomes.accepted++;
    winners.set(offer.order_id, (winners.get(offer.order_id) ?? new Set()).add(rider.id));
    await sleep(20 + Math.random() * 80);
    for (const status of ['PICKED_UP', 'DELIVERED']) {
      expect((await move(offer.order_id, rider, status)).status).toBe(200);
    }
    delivered++;
  }

  const deadline = Date.now() + 50_000;
  // One query finds the offers for everybody. With 100 riders polling over HTTP, this process gets so
  // busy that most accepts are late. The endpoint itself is tested in dispatch.test.ts.
  let inbox = new Map<string, { offer_id: string; order_id: string }[]>();
  const readOffers = async () => {
    while (delivered < ORDERS && Date.now() < deadline) {
      const { rows } = await pool.query<{ offer_id: string; order_id: string; rider_id: string }>(
        "SELECT id AS offer_id, order_id, rider_id FROM offers WHERE status = 'PENDING'",
      );
      inbox = Map.groupBy(rows, (offer) => offer.rider_id);
      await sleep(20);
    }
  };
  const askApi = async () => {
    while (delivered < ORDERS && Date.now() < deadline) {
      await offersOf(riders[0]!); // makes the API sweep if no worker does
      await sleep(50);
    }
  };
  const ride = async (rider: Actor) => {
    const busy: Promise<void>[] = [];
    while (delivered < ORDERS && Date.now() < deadline) {
      for (const offer of inbox.get(rider.id) ?? []) {
        if (seen.has(offer.offer_id)) continue;
        seen.add(offer.offer_id);
        busy.push(answer(rider, offer));
      }
      await sleep(20);
    }
    await Promise.all(busy);
  };

  const changeWorkers = async () => {
    while (delivered < changeAfter && Date.now() < deadline) await sleep(10);
    await Promise.all(workers.map((w) => stopWorker(w, 'SIGKILL'))); // jobs die half done
    workers = await Promise.all([startWorker(), startWorker()]);
    return delivered;
  };

  const [deliveredAtChange] = await Promise.all([changeWorkers(), readOffers(), askApi(), ...riders.map(ride)]);
  console.log({ startWith, delivered, deliveredAtChange, offers: seen.size, ...outcomes });

  expect(delivered).toBe(ORDERS);
  expect(deliveredAtChange, 'the change happened mid-run').toBeLessThan(ORDERS);
  expect([...winners.values()].filter((w) => w.size !== 1)).toEqual([]);
  const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status');
  expect(rows).toEqual([{ status: 'DELIVERED', n: ORDERS }]);
  await expectConsistent();
  const held = await pool.query('SELECT sum(slots_used)::int AS n FROM riders');
  expect(held.rows[0].n).toBe(0);
}, 60_000);
