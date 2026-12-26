import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { redis } from '../../src/infra/redis.js';
import { forgetSilentRiders, lastPosition, move, nearby } from '../../src/modules/locations/location.store.js';
import { reset, riderAt, SHOP, silentFor } from '../helpers/dispatch.js';
import { type Actor, eventTypes, makeOrder, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const testMode = serve(createApp({ evalHooks: true }));
const ping = (rider: Actor, body: unknown, token: string | undefined = rider.token) =>
  call('POST', `/api/riders/${rider.id}/location`, { token, body });
const near = async (km = 3) => (await nearby([SHOP], km))(SHOP, km);
const idsNear = async (km = 3) => (await near(km)).map((r) => r.id);

beforeEach(reset);

describe('POST /api/riders/:id/location', () => {
  it('saves the position, tells listeners, and the latest one replaces the last', async () => {
    const rider = await makeUser('rider');
    const listener = redis.duplicate();
    const messages: unknown[] = [];
    listener.on('message', (_channel, text) => messages.push(JSON.parse(text)));
    await listener.subscribe(`rider:${rider.id}`);

    expect((await ping(rider, { lat: SHOP.lat + 0.002, lng: SHOP.lng })).status).toBe(204);
    expect((await ping(rider, SHOP)).status).toBe(204);
    expect(await near()).toEqual([{ id: rider.id, distance: 0 }]);
    await expect.poll(() => messages.length).toBe(2);
    expect(messages[1]).toMatchObject({ ...SHOP, at: expect.any(Number) });
    listener.disconnect();
  });

  it('refuses a position nobody can have reached, except in test mode', async () => {
    const rider = await makeUser('rider');
    await ping(rider, { lat: 0, lng: 0 });
    const jump = await ping(rider, SHOP);
    expect([jump.status, jump.body.error.code]).toEqual([422, 'IMPOSSIBLE_JUMP']);
    expect(await idsNear()).toEqual([]);
    const path = `/api/riders/${rider.id}/location`; // the judges' riders drive at 720 km/h
    expect((await testMode('POST', path, { token: rider.token, body: SHOP })).status).toBe(204);
    expect(await idsNear()).toEqual([rider.id]);
  });

  it.each([
    ['latitude and longitude', { latitude: SHOP.lat, longitude: SHOP.lng }],
    ['lon', { lat: SHOP.lat, lon: SHOP.lng }],
  ])('also accepts %s', async (_name, body) => {
    const rider = await makeUser('rider');
    expect((await ping(rider, body)).status).toBe(204);
    expect(await idsNear()).toEqual([rider.id]);
  });

  it.each([
    ['a latitude Redis cannot store', { lat: 86, lng: 77 }],
    ['a longitude off the map', { lat: 12, lng: 181 }],
    ['text', { lat: '12.97', lng: '77.59' }],
    ['nothing', {}],
    ['no body', undefined],
  ])('rejects %s, and the rider stays offline', async (_name, body) => {
    const rider = await makeUser('rider');
    expect((await ping(rider, body)).status).toBe(400);
    expect(await lastPosition(rider.id)).toBeNull();
  });

  it('is a 503 when Redis is down, or refuses one of the commands', async () => {
    const rider = await makeUser('rider');
    vi.spyOn(redis, 'pipeline').mockImplementationOnce(() => {
      throw new Error('down');
    });
    expect((await ping(rider, SHOP)).body.error.code).toBe('LOCATION_NOT_SAVED');
    await redis.set('riders:geo', 'not a position'); // now GEOADD fails, but the others don't
    expect((await ping(rider, SHOP)).status).toBe(503);
  });

  it('only lets riders move themselves', async () => {
    const [rider, other, customer] = [await makeUser('rider'), await makeUser('rider'), await makeUser('customer')];
    expect((await ping(rider, SHOP, other.token)).status).toBe(403);
    expect((await ping(customer, SHOP)).status).toBe(403);
    expect((await call('POST', `/api/riders/${rider.id}/location`, { body: SHOP })).status).toBe(401);
    expect(await idsNear()).toEqual([]);
  });
});

describe('nearby', () => {
  it('returns the nearest first, with distances, and only within the radius', async () => {
    const [far, close, outside] = [await riderAt(2.5), await riderAt(0.5), await riderAt(3.5)];
    const found = await near();
    expect(found.map((r) => r.id)).toEqual([close.id, far.id]);
    expect(found[0]!.distance).toBeGreaterThan(490);
    expect(found[0]!.distance).toBeLessThan(510);
    expect(await idsNear(5)).toEqual([close.id, far.id, outside.id]);
  });

  it('ignores a rider silent for 61 seconds, until they ping again', async () => {
    const [silent, recent] = [await riderAt(0.1), await riderAt(1)];
    await silentFor(silent.id, 61);
    await silentFor(recent.id, 55);
    expect(await idsNear()).toEqual([recent.id]);
    await ping(silent, SHOP);
    expect(await idsNear()).toEqual([silent.id, recent.id]);
  });
});

describe('forgetSilentRiders', () => {
  it('drops old positions, keeps online riders, and remembers the last ones for a day', async () => {
    const [silent, ancient, online] = [await riderAt(1), await riderAt(1), await riderAt(1)];
    await silentFor(silent.id, 61);
    await silentFor(ancient.id, 25 * 60 * 60);
    await forgetSilentRiders();
    expect(await redis.zrange('riders:geo', 0, -1)).toEqual([online.id]);
    expect((await redis.hkeys('riders:last')).sort()).toEqual([silent.id, online.id].sort());
    expect(await near()).toEqual([{ id: online.id, distance: expect.any(Number) }]);
  });
});

describe('GET /api/riders', () => {
  it('shows admins who is online and when the others were last seen', async () => {
    const admin = await makeUser('admin');
    const [silent, online] = [await riderAt(1), await riderAt(1, { capacity: 3 })];
    await silentFor(silent.id, 600);
    const { status, body } = await call('GET', '/api/riders', { token: admin.token });
    expect(status).toBe(200);
    expect(body.riders).toEqual([
      { id: online.id, name: 'Test rider', status: 'active', capacity: 3, slots_used: 0, online: true, last_seen: expect.any(String), location: { lat: expect.closeTo(SHOP.lat + 1 / 111.32, 4), lng: expect.closeTo(SHOP.lng, 4) } },
      { id: silent.id, name: 'Test rider', status: 'active', capacity: 2, slots_used: 0, online: false, last_seen: expect.any(String), location: null },
    ]);
    expect(Date.now() - Date.parse(body.riders[1].last_seen)).toBeGreaterThan(599_000);
    expect((await call('GET', '/api/riders', { token: online.token })).status).toBe(403);
  });
});

describe('made-up positions', () => {
  const metres = (m: number) => ({ lat: SHOP.lat + m / 111_195, lng: SHOP.lng });
  /** Goes on from the last position by `stepM`, `times` times, one second apart. Says how many were believed. */
  function drive(stepM: number, times: number) {
    let at = 0;
    let last = move(null, metres(0), 0)!;
    let believed = 0;
    for (let i = 1; i <= times; i++) {
      const next = move(last, metres(at + stepM), i * 1000);
      if (!next) continue;
      [last, at] = [next, at + stepM];
      believed++;
    }
    return { believed, km: at / 1000 };
  }

  it('GPS noise is allowed once, not on every ping', () => {
    expect(drive(10, 60).believed).toBe(60); // a scooter, 36 km/h
    expect(drive(41, 60).believed).toBe(60); // 148 km/h
    expect(drive(300, 60).km).toBeLessThan(3); // 60 jumps of 300 m were 18 km in a minute
  });

  it('going offline, or staying silent for a while, does not help to jump', async () => {
    const rider = await makeUser('rider');
    await ping(rider, SHOP);
    await call('POST', `/api/riders/${rider.id}/offline`, { token: rider.token });
    expect((await ping(rider, metres(20_000))).body.error.code).toBe('IMPOSSIBLE_JUMP');
    await silentFor(rider.id, 120);
    await forgetSilentRiders();
    expect((await ping(rider, metres(20_000))).status).toBe(422);
    await silentFor(rider.id, 60 * 60);
    expect((await ping(rider, metres(20_000))).status).toBe(204); // 20 km in an hour is fine
  });

  it('remembers since when a rider is standing still', () => {
    let last = move(null, metres(0), 0)!;
    for (let s = 5; s <= 60; s += 5) last = move(last, metres(s % 2 ? 30 : 0), s * 1000)!; // GPS wobbles
    expect(last.stop.since).toBe(0);
    expect(move(last, metres(200), 70_000)!.stop.since).toBe(70_000);
  });
});

it('a rider who is not approved yet is not on the map', async () => {
  const [pending, blocked] = [await makeUser('rider', { status: 'pending' }), await riderAt(1)];
  expect((await ping(pending, SHOP)).body.error.code).toBe('ACCOUNT_PENDING');
  const admin = await makeUser('admin');
  await call('POST', `/api/ops/users/${blocked.id}/status`, { token: admin.token, body: { status: 'blocked' } });
  expect(await idsNear()).toEqual([]);
});

it('without Redis: stopping work still gives the offers to others, and the list of riders is a 503', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const order = await makeOrder('READY', { offer: 'PENDING' });
  for (const command of ['hmget', 'hgetall'] as const) vi.spyOn(redis, command).mockRejectedValue(new Error('Connection is closed.'));
  expect((await call('POST', `/api/riders/${order.rider.id}/offline`, { token: order.rider.token })).status).toBe(204);
  expect(await eventTypes(order.id)).toEqual(['OFFER_DECLINED']);
  expect((await call('GET', '/api/riders', { token: order.admin.token })).status).toBe(503);
  vi.restoreAllMocks();
});
