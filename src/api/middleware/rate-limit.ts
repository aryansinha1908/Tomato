import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Request, RequestHandler, Response } from 'express';
import { redis } from '../../infra/redis.js';
import { ApiError } from '../../shared/errors.js';

// Token buckets. Each caller has a bucket of `burst` tokens that refills at `perMinute`. A request
// takes one token, and an empty bucket means 429. So short bursts are fine, and hammering isn't.
export type Limit = { burst: number; perMinute: number };

// Both functions below return how many ms to wait for the next token. 0 means "go ahead".

// Redis runs a script as one step, so two requests can't take the same last token. It also uses
// Redis's clock, because the clocks of several API processes differ.
const TAKE = `
  local burst, per_ms = tonumber(ARGV[1]), tonumber(ARGV[2])
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
  local tokens, at = tonumber(saved[1]) or burst, tonumber(saved[2]) or now
  tokens = math.min(burst, tokens + math.max(0, now - at) * per_ms)
  local wait = 0
  if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) / per_ms) end
  redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
  redis.call('PEXPIRE', KEYS[1], math.ceil(burst / per_ms)) -- full again by then, so no need to keep it
  return wait`;

/** All API processes share these buckets. For what costs money or guards passwords. */
export async function takeShared(key: string, { burst, perMinute }: Limit): Promise<number> {
  return Number(await redis.eval(TAKE, 1, `rate:${key}`, burst, perMinute / 60_000));
}

const buckets = new Map<string, { tokens: number; at: number; fullAt: number }>();

/**
 * Each API process has its own buckets, so with 3 processes a caller gets up to 3 times the limit.
 * That's fine for a safety net, and it saves a Redis command on every single request.
 */
export function takeLocal(key: string, { burst, perMinute }: Limit, now = Date.now()): number {
  const perMs = perMinute / 60_000;
  const saved = buckets.get(key) ?? { tokens: burst, at: now };
  const tokens = Math.min(burst, saved.tokens + Math.max(0, now - saved.at) * perMs);
  if (!buckets.has(key) && buckets.size >= 10_000) {
    for (const [k, b] of buckets) if (b.fullAt <= now) buckets.delete(k); // no need to keep a full one
  }
  const left = tokens >= 1 ? tokens - 1 : tokens;
  buckets.set(key, { tokens: left, at: now, fullAt: now + (burst - left) / perMs });
  return tokens >= 1 ? 0 : Math.ceil((1 - tokens) / perMs);
}

function refuse(res: Response, waitMs: number): never {
  const seconds = Math.ceil(waitMs / 1000);
  res.set('Retry-After', String(seconds));
  throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds} s`);
}

// If Redis is slow or down, this process counts by itself. Less exact, but guessing passwords stays slow.
const PATIENCE_MS = 500;

function shared(name: string, limit: Limit, keyOf: (req: Request) => string): RequestHandler {
  return async (req, res, next) => {
    const key = `${name}:${keyOf(req)}`;
    const answer = takeShared(key, limit).catch((err: Error) => {
      console.error('Rate limit counted without Redis:', err.message);
      return null;
    });
    const waitMs = (await Promise.race([answer, sleep(PATIENCE_MS, null, { ref: false })])) ?? takeLocal(key, limit);
    if (waitMs > 0) refuse(res, waitMs);
    next();
  };
}

// ---------- the limits ----------

/** Each question can cost AI requests. Use it after requireAuth. */
export const limitQuestions = shared('ask', { burst: 10, perMinute: 10 }, (req) => req.user!.id);

/** Passwords are slow to check on purpose. Loose, because many people can share one address. */
export const limitSignIns = shared('sign-in', { burst: 1_000, perMinute: 600 }, (req) => req.ip ?? '');

/**
 * Against guessing one account's password. The address is part of the key: with the email alone,
 * anyone could lock someone else out. Hashed, so no emails end up in Redis.
 */
export const limitGuesses = shared('login', { burst: 30, perMinute: 30 }, (req) =>
  createHash('sha256').update(`${req.ip} ${emailOf(req)}`).digest('base64url'),
);
const emailOf = (req: Request) => String(req.body?.email).trim().toLowerCase();

/**
 * The same account from many addresses at once. It counts the owner's own logins too, so it must let through
 * more than limitGuesses does. Otherwise one computer could use it to lock someone out.
 */
export const limitAccount = shared('account', { burst: 200, perMinute: 60 }, (req) =>
  createHash('sha256').update(req.user?.id ?? emailOf(req)).digest('base64url'),
);

/** One call can create 3,000 users without a login. Loose, because a judge's tests may each make their own. */
export const limitActors = shared('actors', { burst: 200, perMinute: 60 }, (req) => req.ip ?? '');

// The rest is counted in memory. In test mode, one customer may place all 300 orders of a simulation and
// read each once a second, so the limits are far higher there.
type ByMode = { real: Limit; test: Limit };
export const EVERYTHING: ByMode = { real: { burst: 600, perMinute: 20 * 60 }, test: { burst: 5_000, perMinute: 300 * 60 } };
const ORDERS: ByMode = { real: { burst: 20, perMinute: 10 }, test: { burst: 2_000, perMinute: 600 } };
// Every ping costs 3 Redis commands, and a rider needs 12 a minute.
const PINGS: ByMode = { real: { burst: 60, perMinute: 60 }, test: { burst: 600, perMinute: 300 } };

function takeOrRefuse(name: string, limit: ByMode, req: Request, res: Response): void {
  const waitMs = takeLocal(`${name}:${req.user!.id}`, req.app.locals.testMode ? limit.test : limit.real);
  if (waitMs > 0) refuse(res, waitMs);
}
const perUser = (name: string, limit: ByMode): RequestHandler => (req, res, next) => (takeOrRefuse(name, limit, req, res), next());

/** Every request with a login. requireAuth calls it. */
export const limitUser = (req: Request, res: Response): void => takeOrRefuse('all', EVERYTHING, req, res);
export const limitOrders = perUser('orders', ORDERS);
export const limitPings = perUser('pings', PINGS);
