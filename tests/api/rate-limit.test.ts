import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { EVERYTHING, takeLocal, takeShared } from '../../src/api/middleware/rate-limit.js';
import { redis } from '../../src/infra/redis.js';
import { makeUser } from '../helpers/fixtures.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: false, support: { askModel: null } }));
const ask = (token: string) => call('POST', '/api/support/ask', { token, body: { question: 'Where is my order?' } });
const times = <T>(n: number, f: () => Promise<T>) => Promise.all(Array.from({ length: n }, f));
const count = (all: { status: number }[], status: number) => all.filter((r) => r.status === status).length;

afterEach(() => void vi.restoreAllMocks());

describe('questions to support', () => {
  it('lets exactly 10 of 25 simultaneous questions through, and says when to come back', async () => {
    const customer = await makeUser('customer');
    const all = await times(25, () => ask(customer.token));
    expect([count(all, 200), count(all, 429)]).toEqual([10, 15]);

    const refused = all.find((r) => r.status === 429)!;
    expect(refused.body.error).toMatchObject({ code: 'RATE_LIMITED', details: [] });
    const wait = Number(refused.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(6); // 10 a minute is one every 6 seconds

    expect((await ask((await makeUser('customer')).token)).status).toBe(200); // others notice nothing
    expect((await call('GET', '/api/orders', { token: customer.token })).status).toBe(200); // nor do other routes
  });

  it('shares the count through Redis, and forgets it once the bucket is full again', async () => {
    const customer = await makeUser('customer');
    await ask(customer.token);
    const ttl = await redis.pttl(`rate:ask:${customer.id}`);
    expect(ttl).toBeGreaterThan(50_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('Redis is down'))],
    ['hangs', () => new Promise(() => {})],
  ])('still answers, and still counts, when Redis %s', async (_name, broken) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(redis, 'eval').mockImplementation(broken as never);
    const { token } = await makeUser('customer');
    const start = performance.now();
    expect(count(await times(12, () => ask(token)), 200)).toBe(10);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('login', () => {
  const login = (email: string, password: string, ip: string) =>
    call('POST', '/api/auth/login', { body: { email, password }, headers: { 'x-forwarded-for': ip } });

  it('stops guessing at one account, without locking out its owner or anyone else', async () => {
    const [mine, password] = ['asha@example.com', 'correct horse'];
    await call('POST', '/api/auth/register', { body: { role: 'customer', name: 'Asha', email: mine, password } });
    const guesses = await times(35, () => login(mine, 'wrong password', '203.0.113.1'));
    expect(count(guesses, 401)).toBeGreaterThanOrEqual(30);
    expect(count(guesses, 429)).toBeGreaterThanOrEqual(1);
    // The same account in other letters. Several, because on a slow machine a token may be back by now.
    const again = await times(10, () => login(' ASHA@example.com', password, '203.0.113.1'));
    expect(count(again, 429)).toBeGreaterThanOrEqual(1);
    expect((await login(mine, password, '203.0.113.2')).status).toBe(200); // the owner, somewhere else
    expect((await login('other@example.com', 'whatever', '203.0.113.1')).status).toBe(401); // same address
  });
});

describe('every request with a login', () => {
  it('is limited far above what one busy test user sends', async () => {
    const { id, token } = await makeUser('customer');
    const me = () => call('GET', '/api/auth/me', { token });
    expect((await me()).status).toBe(200);
    // Emptied a second from now, so it can't refill before the request below arrives.
    const soon = Date.now() + 1_000;
    for (let i = 0; i < EVERYTHING.real.burst; i++) expect(takeLocal(`all:${id}`, EVERYTHING.real, soon)).toBe(0);
    const refused = await me();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('1');
  });
});

describe('the bucket', () => {
  // The same rules in memory and in Redis. 600 a minute is one every 100 ms.
  const limit = { burst: 3, perMinute: 600 };

  it.each([
    ['in memory', async (key: string) => takeLocal(key, limit)],
    ['in Redis', (key: string) => takeShared(key, limit)],
  ])('%s: allows a burst, refills steadily and never holds more than the burst', async (key, take) => {
    expect(await take(key)).toBe(0); // 2 left
    await sleep(250); // 2.5 more would make 4.5, but only 3 fit
    const start = performance.now();
    let [taken, wait] = [0, 0];
    while ((wait = await take(key)) === 0) taken++;
    expect(taken).toBeGreaterThanOrEqual(3);
    expect(taken).toBeLessThanOrEqual(3 + (performance.now() - start) / 100);
    expect(wait).toBeLessThanOrEqual(100);
    await sleep(wait + 5);
    expect(await take(key)).toBe(0);
  });
});
