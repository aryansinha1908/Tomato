import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { pool } from '../../src/infra/postgres.js';
import { closeOffer, dispatch, expire } from '../../src/modules/dispatch/dispatch.service.js';
import { acceptOffer } from '../../src/modules/dispatch/offer.service.js';
import { isWorkLeftUndone, repairSlots, sweep } from '../../src/modules/dispatch/sweep.js';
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
  const offer = (await offersOf(rider)).find((o) => o.order_id === order.id);
  return { order, offerId: offer!.offer_id };
}

beforeEach(reset);
afterEach(expectConsistent);

describe('choosing a rider', () => {
  it('offers to the nearest and reserves a slot', async () => {
    const [far, near] = [await riderAt(2), await riderAt(1)];
    const order = await makeOrder('READY');
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: near.id });
    expect(await offersOf(near)).toMatchObject([{ offer_id: expect.any(String), order_id: order.id }]);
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
  const run = () => sweep({ thorough: false });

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
    expect(await offersOf(rider)).toMatchObject([{ offer_id: expect.any(String), order_id: second.id }]);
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
    // Both offers go out at the same moment, so either can be the first in the list.
    expect((await offersOf(rider)).map((o) => o.order_id).sort()).toEqual([orders[3], orders[1]].sort());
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
    await sweep({ thorough: true });
    await sweep({ thorough: true });
    expect(await eventTypes(order.id)).toEqual(['NO_RIDER_AVAILABLE']);
    const rider = await riderAt(1);
    await sweep({ thorough: true });
    expect(await offersOf(rider)).toMatchObject([{ offer_id: expect.any(String), order_id: order.id }]);
  });

  it('two workers sweeping at once send one offer per order', async () => {
    await Promise.all([1, 1.2, 1.4].map((km) => riderAt(km)));
    const orders = await Promise.all(Array.from({ length: 5 }, () => makeOrder('READY')));
    for (const order of orders) await readySince(order.id, 5);
    await Promise.all([run(), run(), run()]);
    for (const order of orders) expect(await eventTypes(order.id)).toEqual(['OFFER_SENT']);
  });
});

describe('riders who say no, go home or stop looking', () => {
  const decline = (rider: Actor, offerId: string) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/decline`, { token: rider.token });

  it('an offer says where to go and how far, but not the exact address', async () => {
    const rider = await riderAt(1);
    await offered(rider);
    const [offer] = (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
    expect(offer).toMatchObject({ pickup: { name: 'Test restaurant', lat: 12.97, lng: 77.59 }, drop_area: { lat: 12.98, lng: 77.6 }, trip_m: 1500 });
    expect(offer.distance_m).toBeGreaterThan(990);
    expect(Date.parse(offer.expires_at)).toBeGreaterThan(Date.now());
  });

  it('declining frees the slot, and the next rider is asked', async () => {
    const [near, far] = [await riderAt(1), await riderAt(2)];
    const { order, offerId } = await offered(near);
    expect((await decline(near, offerId)).status).toBe(204);
    expect(await slotsUsed(near.id)).toBe(0);
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: far.id });
    expect((await decline(near, offerId)).status).toBe(204); // again: still declined
    expect((await decline(near, (await offersOf(far))[0]!.offer_id)).status).toBe(404); // not theirs
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT', 'OFFER_DECLINED', 'OFFER_SENT']);
  });

  it("the only rider who just said no isn't asked again at once", async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    await decline(rider, offerId);
    expect(await dispatch(order.id)).toEqual({ result: 'no_rider' });
    await pool.query("UPDATE offers SET responded_at = now() - interval '2 minutes'");
    expect(await dispatch(order.id)).toMatchObject({ result: 'offered' });
  });

  it('an accepted offer is given back in another way', async () => {
    const rider = await riderAt(1);
    const { offerId } = await offered(rider);
    await accept(rider, offerId);
    expect((await decline(rider, offerId)).body.error.code).toBe('OFFER_ACCEPTED');
  });

  it('going offline stops new offers and gives open ones to others', async () => {
    const [near, far] = [await riderAt(1), await riderAt(2)];
    const { order } = await offered(near);
    expect((await call('POST', `/api/riders/${near.id}/offline`, { token: near.token })).status).toBe(204);
    expect(await slotsUsed(near.id)).toBe(0);
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: far.id });
    const other = await makeOrder('READY');
    expect(await dispatch(other.id)).toEqual({ result: 'offered', riderId: far.id });
  });

  it('whoever ignored an offer is asked after the others, until they take one', async () => {
    const endWaiting = () => pool.query("UPDATE orders SET status = 'CANCELLED' WHERE rider_id IS NULL");
    const [silent, awake] = [await riderAt(0.5, { capacity: 5 }), await riderAt(2)];
    const { offerId } = await offered(silent);
    await setDeadline(offerId, -1);
    await closeOffer(offerId);
    await endWaiting();
    expect(await dispatch((await makeOrder('READY')).id)).toEqual({ result: 'offered', riderId: awake.id });
  });

  it('riders who are not approved, or blocked, get nothing', async () => {
    const [pending, blocked] = [await riderAt(1), await riderAt(1)];
    await pool.query("UPDATE users SET status = 'pending' WHERE id = $1", [pending.id]);
    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [blocked.id]);
    expect(await dispatch((await makeOrder('READY')).id)).toEqual({ result: 'no_rider' });
  });
});

describe('fairness and safety of the sweep', () => {
  it("a new order doesn't take the rider an older one is waiting for", async () => {
    const rider = await riderAt(1, { capacity: 1 });
    const [old, fresh] = [await makeOrder('READY'), await makeOrder('READY')];
    await readySince(old.id, 30);
    expect(await dispatch(fresh.id)).toEqual({ result: 'done' }); // the sweep's turn
    await sweep({ thorough: false });
    expect(await offersOf(rider)).toMatchObject([{ order_id: old.id }]);
  });

  it("one order that can't be handled doesn't stop the others", async () => {
    const [bad, good] = [await makeOrder('READY', { offer: 'PENDING' }), await makeOrder('READY', { offer: 'PENDING' })];
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 minute' WHERE order_id = $1", [bad.id]); // handled first
    await pool.query("UPDATE offers SET expires_at = now() - interval '5 seconds' WHERE order_id = $1", [good.id]);
    // This rider's counter is wrong, so giving the slot back would make it negative, which Postgres refuses.
    await pool.query('UPDATE riders SET slots_used = 0 WHERE id = $1', [bad.rider.id]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sweep({ thorough: false });
    expect(logged).toHaveBeenCalled();
    expect(await eventTypes(bad.id)).toEqual([]);
    expect(await eventTypes(good.id)).toEqual(['OFFER_EXPIRED']);
    await repairSlots(); // counts again, and then the next sweep can close it
    await sweep({ thorough: false });
    expect(await eventTypes(bad.id)).toEqual(['OFFER_EXPIRED']);
    vi.restoreAllMocks();
  });

  it('wrong slot counters are repaired and reported', async () => {
    const [tooHigh, tooLow, right] = [await riderAt(1), await riderAt(1.1), await riderAt(9)];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = await offered(tooHigh);
    await pool.query('UPDATE riders SET slots_used = 2 WHERE id = $1', [tooHigh.id]);
    await pool.query('UPDATE offers SET rider_id = $2 WHERE id = $1', [order.offerId, tooLow.id]);
    await repairSlots();
    expect([await slotsUsed(tooHigh.id), await slotsUsed(tooLow.id), await slotsUsed(right.id)]).toEqual([0, 1, 0]);
    const { rows } = await pool.query("SELECT subject FROM problems WHERE kind = 'SLOTS_REPAIRED' ORDER BY subject");
    expect(rows.map((r) => r.subject)).toEqual([tooHigh.id, tooLow.id].sort());
    vi.restoreAllMocks();
  });

  it('gives up on orders that go nowhere, and owes the money back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const [unpaid, cooking, waiting] = [await makeOrder('PLACED'), await makeOrder('ACCEPTED'), await makeOrder('READY', { offer: 'PENDING' })];
    const fresh = [await makeOrder('PLACED'), await makeOrder('ACCEPTED'), await makeOrder('READY')];
    const cake = await makeOrder('ACCEPTED'); // takes 3 hours, and is only now a little late
    await pool.query("UPDATE orders SET accepted_at = now() - interval '4 hours', promised_at = now() - interval '20 minutes' WHERE id = $1", [cake.id]);
    const carried = await makeOrder('READY', { offer: 'ACCEPTED' }); // has a rider: a person decides
    await pool.query("UPDATE orders SET placed_at = now() - interval '61 minutes' WHERE id = $1", [unpaid.id]);
    await pool.query("UPDATE orders SET accepted_at = now() - interval '181 minutes' WHERE id = $1", [cooking.id]);
    await pool.query("UPDATE orders SET ready_at = now() - interval '121 minutes' WHERE id = ANY($1::uuid[])", [[waiting.id, carried.id]]);
    await sweep({ thorough: true });
    const read = async (id: string) => (await pool.query('SELECT status, refund_owed, cancel_reason FROM orders WHERE id = $1', [id])).rows[0];
    expect(await read(unpaid.id)).toEqual({ status: 'CANCELLED', refund_owed: 0, cancel_reason: 'It was not paid within an hour' });
    expect(await read(cooking.id)).toMatchObject({ status: 'CANCELLED', refund_owed: 240 });
    expect(await read(waiting.id)).toEqual({ status: 'CANCELLED', refund_owed: 240, cancel_reason: 'We found no rider' });
    expect(await slotsUsed(waiting.rider.id)).toBe(0);
    expect(await Promise.all(fresh.map(async (o) => (await read(o.id)).status))).toEqual(['PLACED', 'ACCEPTED', 'READY']);
    expect([(await read(cake.id)).status, (await read(carried.id)).status]).toEqual(['ACCEPTED', 'READY']);
    vi.restoreAllMocks();
  });

  it('food that waited for hours still goes before newer food', async () => {
    const rider = await riderAt(1, { capacity: 1 });
    const [old, fresh] = [await makeOrder('READY'), await makeOrder('READY')];
    await readySince(old.id, 100 * 60);
    await readySince(fresh.id, 5);
    expect(await dispatch(fresh.id)).toEqual({ result: 'done' }); // not its turn
    await sweep({ thorough: false });
    expect(await offersOf(rider)).toMatchObject([{ order_id: old.id }]);
  });

  it('after two riders who did not answer, those who took an order today are asked first', async () => {
    const [good, ...silent] = [await riderAt(2.5), await riderAt(0.1), await riderAt(0.2), await riderAt(0.3), await riderAt(0.4)];
    const delivered = await makeOrder('DELIVERED');
    await pool.query('UPDATE offers SET rider_id = $2, responded_at = now() WHERE order_id = $1', [delivered.id, good.id]);
    const order = await makeOrder('READY');
    for (const rider of silent.slice(0, 2)) {
      expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: rider!.id });
      await pool.query("UPDATE offers SET expires_at = now() WHERE order_id = $1 AND status = 'PENDING'", [order.id]);
      await closeOffer((await pool.query("SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING'", [order.id])).rows[0].id);
    }
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: good.id });
  });

  it('health notices food without an offer, however long it waits, and orders nobody ends', async () => {
    const order = await makeOrder('READY');
    const isStuckAfter = async (minutes: number) => (await readySince(order.id, minutes * 60), isWorkLeftUndone());
    expect([await isStuckAfter(0), await isStuckAfter(2), await isStuckAfter(100)]).toEqual([false, true, true]);
    await pool.query("UPDATE orders SET status = 'PLACED', placed_at = now() - interval '65 minutes' WHERE id = $1", [order.id]);
    expect(await isWorkLeftUndone()).toBe(false); // the sweep may be about to end it
    await pool.query("UPDATE orders SET placed_at = now() - interval '71 minutes' WHERE id = $1", [order.id]);
    expect(await isWorkLeftUndone()).toBe(true);
  });

  it('the alarm rings again if an order is still stuck an hour after someone closed the problem', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = await makeOrder('PICKED_UP');
    await pool.query("UPDATE orders SET promised_at = now() - interval '31 minutes' WHERE id = $1", [order.id]);
    const open = async () => (await sweep({ thorough: true }), (await pool.query('SELECT id FROM problems WHERE resolved_at IS NULL')).rowCount);
    expect(await open()).toBe(1);
    await pool.query('UPDATE problems SET resolved_at = now()');
    expect(await open()).toBe(0);
    await pool.query("UPDATE problems SET resolved_at = now() - interval '61 minutes'");
    expect(await open()).toBe(1);
    expect(logged.mock.calls.filter(([word]) => word === 'ALERT:')).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it('puts an order that is half an hour over its promise on the list of problems, once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = await makeOrder('PICKED_UP');
    await pool.query("UPDATE orders SET promised_at = now() - interval '31 minutes' WHERE id = $1", [order.id]);
    await sweep({ thorough: true });
    await sweep({ thorough: true });
    const { rows } = await pool.query('SELECT kind, order_id FROM problems');
    expect(rows).toEqual([{ kind: 'ORDER_STUCK', order_id: order.id }]);
    vi.restoreAllMocks();
  });
});

describe('taking an order away from its rider', () => {
  const unassign = (orderId: string, who: Actor) => call('POST', `/api/orders/${orderId}/unassign`, { token: who.token, body: { reason: 'Flat tyre' } });
  async function carried() {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    await accept(rider, offerId);
    return { rider, order };
  }
  const pickUp = (orderId: string, rider: Actor) => call('POST', `/api/orders/${orderId}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });

  it('a rider gives it back before the pickup, and someone else gets it', async () => {
    const { rider, order } = await carried();
    const next = await riderAt(2);
    const res = await unassign(order.id, rider);
    expect(res.body).toMatchObject({ status: 'READY', rider_id: null, assigned_at: null });
    expect(await slotsUsed(rider.id)).toBe(0);
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: next.id });
    expect((await call('GET', `/api/orders/${order.id}`, { token: rider.token })).status).toBe(403); // not theirs any more
    await cancel(order.id, order.admin);
    expect(await dispatch(order.id)).toEqual({ result: 'done' });
  });

  it('is never offered to the same rider again', async () => {
    const { rider, order } = await carried();
    await unassign(order.id, rider);
    expect(await dispatch(order.id)).toEqual({ result: 'no_rider' });
  });

  it('after the pickup only an admin can, and can then also cancel it: no order is stuck for ever', async () => {
    const { rider, order } = await carried();
    await pickUp(order.id, rider);
    expect((await unassign(order.id, rider)).status).toBe(409);
    expect((await cancel(order.id, order.admin)).status).toBe(409); // the rule of the brief
    const res = await unassign(order.id, order.admin);
    // The food is gone with the rider, so it isn't READY: nobody could pick it up. The kitchen makes it again.
    expect(res.body).toMatchObject({ status: 'ACCEPTED', rider_id: null, picked_up_at: null, ready_at: null, remakes: 1 });
    expect(await slotsUsed(rider.id)).toBe(0);
    expect((await cancel(order.id, order.admin)).body).toMatchObject({ status: 'CANCELLED', refund_due: true, refund_owed: 240 });
  });

  it('if the food came back, another rider can take it at once', async () => {
    const { rider, order } = await carried();
    await pickUp(order.id, rider);
    const next = await riderAt(2);
    const res = await call('POST', `/api/orders/${order.id}/unassign`, { token: order.admin.token, body: { food_is_back: true } });
    expect(res.body).toMatchObject({ status: 'READY', remakes: 0, picked_up_at: null });
    expect(await dispatch(order.id)).toEqual({ result: 'offered', riderId: next.id });
  });

  it('whoever takes and gives back 5 orders in a day gets no more: each one showed them an address', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rider = await riderAt(1);
    for (let i = 0; i < 5; i++) {
      const { order, offerId } = await offered(rider);
      await accept(rider, offerId);
      expect((await unassign(order.id, rider)).status).toBe(200);
      await cancel(order.id, order.admin);
    }
    const order = await makeOrder('READY');
    expect(await dispatch(order.id)).toEqual({ result: 'no_rider' });
    expect((await pool.query("SELECT subject FROM problems WHERE kind = 'RIDER_GIVES_BACK'")).rows).toEqual([{ subject: rider.id }]);
    // An admin who approves them again lifts it.
    await call('POST', `/api/ops/users/${rider.id}/status`, { token: order.admin.token, body: { status: 'active' } });
    expect(await dispatch(order.id)).toMatchObject({ result: 'offered' });
    vi.restoreAllMocks();
  });

  it('nobody else can, and not without a rider', async () => {
    const { order } = await carried();
    for (const who of [order.customer, order.restaurant, await makeUser('rider')]) expect((await unassign(order.id, who)).status).toBe(403);
    expect((await unassign((await makeOrder('READY')).id, order.admin)).body.error.code).toBe('NO_RIDER_TO_REMOVE');
    expect((await unassign((await makeOrder('DELIVERED')).id, order.admin)).status).toBe(409);
  });
});

describe('blocking an account', () => {
  const block = async (who: Actor) =>
    expect((await call('POST', `/api/ops/users/${who.id}/status`, { token: (await makeUser('admin')).token, body: { status: 'blocked' } })).status).toBe(200);
  const read = async (id: string) => (await pool.query('SELECT status, rider_id, refund_owed FROM orders WHERE id = $1', [id])).rows[0];
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it('of a rider: what they have not picked up goes to others, and the rest to a person', async () => {
    const rider = await riderAt(1, { capacity: 3 });
    const [asked, coming, carrying] = [await offered(rider), await offered(rider), await offered(rider)];
    for (const { offerId } of [coming, carrying]) await accept(rider, offerId);
    await call('POST', `/api/orders/${carrying.order.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    await block(rider);
    expect(await read(asked.order.id)).toMatchObject({ status: 'READY', rider_id: null });
    expect(await read(coming.order.id)).toMatchObject({ status: 'READY', rider_id: null });
    expect(await read(carrying.order.id)).toMatchObject({ status: 'PICKED_UP', rider_id: rider.id });
    expect((await pool.query("SELECT order_id FROM problems WHERE kind = 'LEFT_BEHIND'")).rows).toEqual([{ order_id: carrying.order.id }]);
    const next = await riderAt(2, { capacity: 3 });
    expect(await dispatch(asked.order.id)).toEqual({ result: 'offered', riderId: next.id });
  });

  it('of a restaurant: nobody waits for food that never comes', async () => {
    const [cooking, unpaid] = [await makeOrder('ACCEPTED'), await makeOrder('PLACED')];
    await pool.query('UPDATE orders SET restaurant_id = $1 WHERE id = $2', [cooking.restaurant.id, unpaid.id]);
    await block(cooking.restaurant);
    expect(await read(cooking.id)).toMatchObject({ status: 'CANCELLED', refund_owed: 240 });
    expect(await read(unpaid.id)).toMatchObject({ status: 'CANCELLED', refund_owed: 0 });
  });

  it('a rider who is blocked at that very moment cannot take an order any more', async () => {
    const rider = await riderAt(1);
    const { order, offerId } = await offered(rider);
    await pool.query("UPDATE users SET status = 'blocked' WHERE id = $1", [rider.id]);
    await expect(acceptOffer(rider.id, offerId)).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED' }); // past the check of the login
    expect(await read(order.id)).toMatchObject({ rider_id: null });
  });
});
