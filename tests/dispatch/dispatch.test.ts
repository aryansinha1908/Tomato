import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { closeOffer, dispatch, expire } from '../../src/modules/dispatch/dispatch.service.js';
import { sweep } from '../../src/modules/dispatch/sweep.js';
import { expectConsistent, reset, riderAt } from '../helpers/dispatch.js';
import { type Actor, eventTypes, makeOrder, makeUser, slotsUsed } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));

const offersOf = async (rider: Actor): Promise<{ offer_id: string; order_id: string }[]> =>
  (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
const accept = (rider: Actor, offerId: string, token = rider.token) =>
  call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token });
const cancel = (orderId: string, admin: Actor) =>
  call('POST', `/api/orders/${orderId}/status`, { token: admin.token, body: { status: 'CANCELLED' } });

/** Moves an offer's deadline, instead of making the test wait for it. */
const setDeadline = (offerId: string, ms: number) =>
  pool.query("UPDATE offers SET expires_at = clock_timestamp() + $2 * interval '1 ms' WHERE id = $1", [offerId, ms]);
const readySince = (orderId: string, seconds: number) =>
  pool.query("UPDATE orders SET ready_at = now() - $2 * interval '1 second' WHERE id = $1", [orderId, seconds]);
const riderOf = async (orderId: string) =>
  (await pool.query('SELECT rider_id FROM orders WHERE id = $1', [orderId])).rows[0].rider_id;

/** A READY order, already offered to `rider`. */
async function offered(rider: Actor) {
  const order = await makeOrder('READY');
  expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: rider.id });
  const [offer] = await offersOf(rider);
  return { order, offerId: offer!.offer_id };
}

beforeEach(reset);
afterEach(expectConsistent);

describe('choosing a rider', () => {
  it('offers to the nearest and reserves a slot', async () => {
    const [far, near] = [await riderAt(2), await riderAt(1)];
    const order = await makeOrder('READY');
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: near.id });
    expect(await offersOf(near)).toEqual([{ offer_id: expect.any(String), order_id: order.id }]);
    expect(await offersOf(far)).toEqual([]);
    expect([await slotsUsed(near.id), await slotsUsed(far.id)]).toEqual([1, 0]);
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT']);
  });

  it('skips riders with no free slot', async () => {
    const [near, far] = [await riderAt(1, { capacity: 1 }), await riderAt(2)];
    await dispatch((await makeOrder('READY')).id);
    expect(await dispatch((await makeOrder('READY')).id)).toEqual({ result: 'offered', riderId: far.id });
    expect(await slotsUsed(near.id)).toBe(1);
  });

  it.each([
    [0, 2.9, 'offered'],
    [5, 3.1, 'no_rider'],
    [12, 4.9, 'offered'],
    [15, 5.1, 'no_rider'],
    [25, 7.9, 'offered'],
    [300, 8.1, 'no_rider'],
  ])('after %i seconds, a rider %f km away: %s', async (waited, km, result) => {
    await riderAt(km);
    const order = await makeOrder('READY');
    await readySince(order.id, waited);
    expect((await dispatch(order.id)).result).toBe(result);
  });

  it.each(['PLACED', 'ACCEPTED', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const)('never offers a %s order', async (status) => {
    await riderAt(1);
    expect(await dispatch((await makeOrder(status)).id)).toEqual({ result: 'done' });
  });

  it('the same job many times at once sends one offer', async () => {
    const riders = [await riderAt(1), await riderAt(1.1), await riderAt(1.2)];
    const order = await makeOrder('READY');
    const all = await Promise.all(Array.from({ length: 10 }, () => dispatch(order.id)));
    expect(all.filter((r) => r.result === 'offered')).toHaveLength(1);
    const slots = await Promise.all(riders.map((r) => slotsUsed(r.id)));
    expect(slots.reduce((a, b) => a + b)).toBe(1);
  });

  it('20 orders at once never take more than a rider can carry', async () => {
    const riders = [await riderAt(1, { capacity: 3 }), await riderAt(1.1, { capacity: 2 })];
    const orders = await Promise.all(Array.from({ length: 20 }, () => makeOrder('READY')));
    const all = await Promise.all(orders.map((o) => dispatch(o.id)));
    expect(all.filter((r) => r.result === 'offered')).toHaveLength(5);
    expect(await Promise.all(riders.map((r) => slotsUsed(r.id)))).toEqual([3, 2]);
  });
});

describe('accepting', () => {
  it('assigns the order, and the rider keeps the slot', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    const res = await accept(rider, offerId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: order.id, status: 'READY', total: 240, rider_id: rider.id });
    expect(res.body.assigned_at).not.toBeNull();
    expect(await offersOf(rider)).toEqual([]);
    expect(await slotsUsed(rider.id)).toBe(1);
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT', 'RIDER_ASSIGNED']);
  });

  it('10 times at once gives the same answer and assigns once', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    const all = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offerId)));
    expect(all.map((r) => [r.status, r.body.rider_id])).toEqual(Array(10).fill([200, rider.id]));
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT', 'RIDER_ASSIGNED']);
  });

  it('too late is a 409, even though no expiry job has run', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    await setDeadline(offerId, -1);
    expect(await offersOf(rider)).toEqual([]);
    const res = await accept(rider, offerId);
    expect([res.status, res.body.error.code]).toEqual([409, 'OFFER_EXPIRED']);
    expect(await riderOf(order.id)).toBeNull();
  });

  it('an order cancelled meanwhile is a 409', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    await cancel(order.id, order.admin);
    const res = await accept(rider, offerId);
    expect([res.status, res.body.error.code]).toEqual([409, 'OFFER_CANCELLED']);
    expect(await slotsUsed(rider.id)).toBe(0);
  });

  it("someone else's offer cannot be seen or accepted", async () => {
    const [rider, other] = [await riderAt(1), await riderAt(2)];
    const { order, offerId } = await offered(rider);
    expect((await accept(other, offerId)).status).toBe(404); // their own URL, not their offer
    expect((await accept(rider, offerId, other.token)).status).toBe(403); // not their URL
    expect((await call('GET', `/api/riders/${rider.id}/offers`, { token: other.token })).status).toBe(403);
    expect(await riderOf(order.id)).toBeNull();
  });

  it('checks the ids and the login', async () => {
    const rider = await riderAt(1);
    expect((await accept(rider, 'nope')).status).toBe(400);
    expect((await accept(rider, randomUUID())).status).toBe(404);
    expect((await call('POST', `/api/riders/${rider.id}/offers/${randomUUID()}/accept`)).status).toBe(401);
    const customer = await makeUser('customer');
    expect((await call('GET', `/api/riders/${customer.id}/offers`, { token: customer.token })).status).toBe(403);
  });
});

describe('no answer', () => {
  it('moves on to the next rider, then starts again with the nearest', async () => {
    const [near, far] = [await riderAt(1), await riderAt(2)];
    const { order, offerId } = await offered(near);
    await setDeadline(offerId, -1);
    await expire(offerId);
    expect(await slotsUsed(near.id)).toBe(0);
    const [second] = await offersOf(far);
    await setDeadline(second!.offer_id, -1);
    await expire(second!.offer_id);
    expect(await offersOf(near)).toHaveLength(1);
    expect(await eventTypes(order.id)).toEqual([
      'OFFER_SENT', 'OFFER_EXPIRED', 'OFFER_SENT', 'OFFER_EXPIRED', 'OFFER_SENT',
    ]);
  });

  it('an expiry job that runs early, twice, or after the accept changes nothing', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    expect(await closeOffer(offerId)).toBeNull(); // early
    await accept(rider, offerId);
    await setDeadline(offerId, -1);
    expect(await closeOffer(offerId)).toBeNull(); // after the accept
    expect(await closeOffer(randomUUID())).toBeNull(); // unknown
    expect(await riderOf(order.id)).toBe(rider.id);

    const next = await offered(rider);
    await setDeadline(next.offerId, -1);
    const all = await Promise.all([closeOffer(next.offerId), closeOffer(next.offerId)]);
    expect(all.filter(Boolean)).toEqual([next.order.id]); // twice
  });
});

describe('races', () => {
  it('accept against expire: exactly one wins', async () => {
    const wins = { accept: 0, expire: 0 };
    for (let round = 0; round < 60; round++) {
      const rider = await riderAt(1);
      const order = await makeOrder('READY');
      await dispatch(order.id);
      const [offer] = await offersOf(rider);
      await setDeadline(offer!.offer_id, round % 12); // around the moment both arrive
      const [accepted, expired] = await Promise.all([
        accept(rider, offer!.offer_id),
        new Promise((r) => setTimeout(r, round % 12)).then(() => closeOffer(offer!.offer_id)),
      ]);
      if (accepted.status === 200) {
        wins.accept++;
        expect(expired).toBeNull();
        expect([await riderOf(order.id), await slotsUsed(rider.id)]).toEqual([rider.id, 1]);
      } else {
        wins.expire++;
        expect(accepted.body.error.code).toBe('OFFER_EXPIRED');
        expect(await riderOf(order.id)).toBeNull();
      }
      await expectConsistent();
      await reset();
    }
    expect(wins.accept, 'the rider won some rounds').toBeGreaterThan(0);
    expect(wins.expire, 'the deadline won some rounds').toBeGreaterThan(0);
  }, 30_000);

  it('accept against cancel: the order ends cancelled and the slot is free', async () => {
    for (let round = 0; round < 20; round++) {
      const rider = await riderAt(1);
      const { order, offerId } = await offered(rider);
      const [accepted, cancelled] = await Promise.all([accept(rider, offerId), cancel(order.id, order.admin)]);
      expect(cancelled.status).toBe(200);
      expect([200, 409]).toContain(accepted.status);
      expect(await slotsUsed(rider.id)).toBe(0);
      await expectConsistent();
      await reset();
    }
  }, 30_000);
});

describe('sweep', () => {
  const run = () => sweep({ longWaits: false });

  it('offers a waiting order once a slot frees', async () => {
    const rider = await riderAt(1, { capacity: 1 });
    const { order: first, offerId } = await offered(rider);
    await accept(rider, offerId);
    const second = await makeOrder('READY');
    await readySince(second.id, 5);
    expect(await dispatch(second.id)).toEqual({ result: 'no_rider' });
    await run();
    expect(await offersOf(rider)).toEqual([]);

    for (const status of ['PICKED_UP', 'DELIVERED']) {
      await call('POST', `/api/orders/${first.id}/status`, { token: rider.token, body: { status } });
    }
    await run();
    expect(await offersOf(rider)).toEqual([{ offer_id: expect.any(String), order_id: second.id }]);
  });

  it('repairs a lost dispatch job and a lost expiry job', async () => {
    const [near, far] = [await riderAt(1), await riderAt(2)];
    const order = await makeOrder('READY');
    await readySince(order.id, 2);
    await run();
    const [offer] = await offersOf(near);
    expect(offer!.order_id).toBe(order.id);

    await setDeadline(offer!.offer_id, -2_000);
    await run();
    expect(await slotsUsed(near.id)).toBe(0);
    expect(await offersOf(far)).toHaveLength(1);
  });

  it('serves the longest wait first and never overfills a rider', async () => {
    const rider = await riderAt(1, { capacity: 2 });
    const orders = [];
    for (const waited of [5, 8, 3, 9]) {
      const order = await makeOrder('READY');
      await readySince(order.id, waited);
      orders.push(order.id);
    }
    await run();
    expect((await offersOf(rider)).map((o) => o.order_id)).toEqual([orders[3], orders[1]]);
  });

  it('leaves offers that are still open alone', async () => {
    const rider = await riderAt(1);
    const { order } = await offered(rider);
    await readySince(order.id, 5);
    await run();
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT']);
  });

  it('an order waiting 16 minutes is reported to ops once, and still offered', async () => {
    const order = await makeOrder('READY');
    await readySince(order.id, 16 * 60);
    await sweep({ longWaits: true });
    await sweep({ longWaits: true });
    expect(await eventTypes(order.id)).toEqual(['NO_RIDER_AVAILABLE']);
    const rider = await riderAt(1);
    await sweep({ longWaits: true });
    expect(await offersOf(rider)).toEqual([{ offer_id: expect.any(String), order_id: order.id }]);
  });

  it('two workers sweeping at once send one offer per order', async () => {
    await Promise.all([1, 1.2, 1.4].map((km) => riderAt(km)));
    const orders = await Promise.all(Array.from({ length: 5 }, () => makeOrder('READY')));
    for (const order of orders) await readySince(order.id, 5);
    await Promise.all([run(), run(), run()]);
    for (const order of orders) expect(await eventTypes(order.id)).toEqual(['OFFER_SENT']);
  });
});
