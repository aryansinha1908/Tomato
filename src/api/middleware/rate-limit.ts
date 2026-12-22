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

const buckets = new Map<string, { tokens: number; at: number }>();

/**
 * Each API process has its own buckets, so with 3 processes a caller gets up to 3 times the limit.
 * That's fine for a safety net, and it saves a Redis command on every single request.
 */
export function takeLocal(key: string, { burst, perMinute }: Limit, now = Date.now()): number {
  const perMs = perMinute / 60_000;
  const saved = buckets.get(key) ?? { tokens: burst, at: now };
  const tokens = Math.min(burst, saved.tokens + Math.max(0, now - saved.at) * perMs);
  if (!buckets.has(key) && buckets.size >= 10_000) {
    for (const [k, b] of buckets) if (now - b.at > burst / perMs) buckets.delete(k); // full again
  }
  buckets.set(key, { tokens: tokens >= 1 ? tokens - 1 : tokens, at: now });
  return tokens >= 1 ? 0 : Math.ceil((1 - tokens) / perMs);
}

function refuse(res: Response, waitMs: number): never {
  const seconds = Math.ceil(waitMs / 1000);
  res.set('Retry-After', String(seconds));
  throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds} s`);
}

// If Redis is slow or down, let the request through: a missing limit is better than a missing answer.
const PATIENCE_MS = 500;

function shared(name: string, limit: Limit, keyOf: (req: Request) => string): RequestHandler {
  return async (req, res, next) => {
    const answer = takeShared(`${name}:${keyOf(req)}`, limit).catch((err: Error) => {
      console.error('Rate limit not checked:', err.message);
      return 0;
    });
    const waitMs = await Promise.race([answer, sleep(PATIENCE_MS, 0, { ref: false })]);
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
export const limitGuesses = shared('login', { burst: 30, perMinute: 30 }, (req) => {
  const email = String(req.body?.email).trim().toLowerCase();
  return createHash('sha256').update(`${req.ip} ${email}`).digest('base64url');
});

/** Every request with a login. One test customer may place 300 orders and read each once a second. */
export const EVERYTHING: Limit = { burst: 5_000, perMinute: 300 * 60 };
export function limitUser(userId: string, res: Response): void {
  const waitMs = takeLocal(userId, EVERYTHING);
  if (waitMs > 0) refuse(res, waitMs);
}
