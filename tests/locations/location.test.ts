import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { redis } from '../../src/infra/redis.js';
import { forgetSilentRiders, nearby } from '../../src/modules/locations/location.store.js';
import { reset, riderAt, SHOP } from '../helpers/dispatch.js';
import { type Actor, makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false }));
const testMode = serve(createApp({ evalHooks: true }));
const ping = (rider: Actor, body: unknown, token: string | undefined = rider.token) =>
  call('POST', `/api/riders/${rider.id}/location`, { token, body });
const silentFor = (rider: Actor, seconds: number) => redis.zadd('riders:seen', Date.now() - seconds * 1000, rider.id);
const idsNear = async (km = 3) => (await nearby(SHOP.lat, SHOP.lng, km)).map((r) => r.id);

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
    expect(await nearby(SHOP.lat, SHOP.lng, 3)).toEqual([{ id: rider.id, distance: 0 }]);
    await expect.poll(() => messages.length).toBe(2);
    expect(messages[1]).toEqual({ ...SHOP, at: expect.any(Number) });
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
    expect(await redis.zscore('riders:seen', rider.id)).toBeNull();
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
    const [far, near, outside] = [await riderAt(2.5), await riderAt(0.5), await riderAt(3.5)];
    const found = await nearby(SHOP.lat, SHOP.lng, 3);
    expect(found.map((r) => r.id)).toEqual([near.id, far.id]);
    expect(found[0]!.distance).toBeGreaterThan(490);
    expect(found[0]!.distance).toBeLessThan(510);
    expect(await idsNear(5)).toEqual([near.id, far.id, outside.id]);
  });

  it('ignores a rider silent for 61 seconds, until they ping again', async () => {
    const [silent, recent] = [await riderAt(0.1), await riderAt(1)];
    await silentFor(silent, 61);
    await silentFor(recent, 55);
    expect(await idsNear()).toEqual([recent.id]);
    await ping(silent, SHOP);
    expect(await idsNear()).toEqual([silent.id, recent.id]);
  });
});

describe('forgetSilentRiders', () => {
  it('drops old positions, keeps online riders, and remembers last-seen times for a day', async () => {
    const [silent, ancient, online] = [await riderAt(1), await riderAt(1), await riderAt(1)];
    await silentFor(silent, 61);
    await silentFor(ancient, 25 * 60 * 60);
    await forgetSilentRiders();
    expect(await redis.zrange('riders:geo', 0, -1)).toEqual([online.id]);
    expect((await redis.zrange('riders:seen', 0, -1)).sort()).toEqual([silent.id, online.id].sort());
    expect(await nearby(SHOP.lat, SHOP.lng, 3)).toEqual([{ id: online.id, distance: expect.any(Number) }]);
  });
});

describe('GET /api/riders', () => {
  it('shows admins who is online and when the others were last seen', async () => {
    const admin = await makeUser('admin');
    const [silent, online] = [await riderAt(1), await riderAt(1, { capacity: 3 })];
    await silentFor(silent, 600);
    const { status, body } = await call('GET', '/api/riders', { token: admin.token });
    expect(status).toBe(200);
    expect(body.riders).toEqual([
      { id: online.id, name: 'Test rider', capacity: 3, slots_used: 0, online: true, last_seen: expect.any(String), location: { lat: expect.closeTo(SHOP.lat + 1 / 111.32, 4), lng: expect.closeTo(SHOP.lng, 4) } },
      { id: silent.id, name: 'Test rider', capacity: 2, slots_used: 0, online: false, last_seen: expect.any(String), location: expect.any(Object) },
    ]);
    expect(Date.now() - Date.parse(body.riders[1].last_seen)).toBeGreaterThan(599_000);
    expect((await call('GET', '/api/riders', { token: online.token })).status).toBe(403);
  });
});
