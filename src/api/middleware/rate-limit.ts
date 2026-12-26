import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Request, RequestHandler, Response } from 'express';
import { redis } from '../../infra/redis.js';
import { isShared } from '../../modules/auth/access.js';
import { ApiError } from '../../shared/errors.js';

// Token buckets. Each caller has a bucket of `burst` tokens that refills at `perMinute`. A request
// takes one token, and an empty bucket means 429. So short bursts are fine, and hammering isn't.
export type Limit = { burst: number; perMinute: number };

// Both functions below return how many ms to wait for the next token. 0 means "go ahead".

// Redis runs a script as one step, so two requests can't take the same last token. It also uses
// Redis's clock, because the clocks of several API processes differ.
const TAKE = `
  local burst, per_ms, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
  local tokens, at = tonumber(saved[1]) or burst, tonumber(saved[2]) or now
  tokens = math.min(burst, tokens + math.max(0, now - at) * per_ms)
  local wait = 0
  if tokens >= cost then tokens = tokens - cost else wait = math.ceil((cost - tokens) / per_ms) end
  redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
  redis.call('PEXPIRE', KEYS[1], math.ceil(burst / per_ms)) -- full again by then, so no need to keep it
  return wait`;

/** All API processes share these buckets. For what costs money or guards passwords. */
export async function takeShared(key: string, { burst, perMinute }: Limit, cost = 1): Promise<number> {
  return Number(await redis.eval(TAKE, 1, `rate:${key}`, burst, perMinute / 60_000, cost));
}

const buckets = new Map<string, { tokens: number; at: number; fullAt: number }>();

/**
 * Each API process has its own buckets, so with 3 processes a caller gets up to 3 times the limit.
 * That's fine for a safety net, and it saves a Redis command on every single request.
 */
export function takeLocal(key: string, { burst, perMinute }: Limit, { now = Date.now(), cost = 1 } = {}): number {
  const perMs = perMinute / 60_000;
  const saved = buckets.get(key) ?? { tokens: burst, at: now };
  const tokens = Math.min(burst, saved.tokens + Math.max(0, now - saved.at) * perMs);
  if (!buckets.has(key) && buckets.size >= 10_000) {
    for (const [k, b] of buckets) if (b.fullAt <= now) buckets.delete(k); // no need to keep a full one
  }
  const left = tokens >= cost ? tokens - cost : tokens;
  buckets.set(key, { tokens: left, at: now, fullAt: now + (burst - left) / perMs });
  return tokens >= cost ? 0 : Math.ceil((cost - tokens) / perMs);
}

function refuse(res: Response, waitMs: number): never {
  const seconds = Math.ceil(waitMs / 1000);
  res.set('Retry-After', String(seconds));
  throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds} s`);
}

// If Redis is slow or down, this process counts by itself. Less exact, but guessing passwords stays slow.
const PATIENCE_MS = 500;

async function take(key: string, limit: Limit, cost = 1): Promise<number> {
  const answer = takeShared(key, limit, cost).catch((err: Error) => {
    console.error('Rate limit counted without Redis:', err.message);
    return null;
  });
  return (await Promise.race([answer, sleep(PATIENCE_MS, null, { ref: false })])) ?? takeLocal(key, limit, { cost });
}

function shared(name: string, limit: Limit, keyOf: (req: Request) => string | Promise<string>): RequestHandler {
  return async (req, res, next) => {
    const waitMs = await take(`${name}:${await keyOf(req)}`, limit);
    if (waitMs > 0) refuse(res, waitMs);
    next();
  };
}

// ---------- the limits that all processes share ----------

const address = (req: Request) => req.ip ?? '';
const hash = (text: string) => createHash('sha256').update(text).digest('base64url'); // so no emails end up in Redis
const emailOf = (req: Request) => String(req.body?.email).trim().toLowerCase();

/** Each question can cost AI requests. Use it after requireAuth. Visitors of the demo login don't share a bucket. */
export const limitQuestions = shared('ask', { burst: 10, perMinute: 10 }, async (req) =>
  (await isShared(req.user!.id)) ? `${req.user!.id} ${address(req)}` : req.user!.id,
);

/** Is there some of the AI's daily quota left for this address? In test mode, one visitor can be 1,000 customers. */
export const mayAskAi = async (req: Request): Promise<boolean> =>
  (await take(`ai:${address(req)}`, req.app.locals.testMode ? { burst: 100, perMinute: 0.1 } : { burst: 500, perMinute: 5 })) === 0;

/** Passwords are slow to check on purpose. Loose, because many people can share one address. */
export const limitSignIns = shared('sign-in', { burst: 1_000, perMinute: 600 }, address);

/** Against guessing one account's password from one address. */
export const limitGuesses = shared('login', { burst: 30, perMinute: 30 }, (req) => hash(`${address(req)} ${emailOf(req)}`));

const ACCOUNT: Limit = { burst: 200, perMinute: 60 };
const FEW_TRIES: Limit = { burst: 3, perMinute: 0.2 };

/**
 * Against guessing one account's password from many addresses at once. The owner must still get in while that
 * goes on. So when the account's bucket is empty, every address has 3 tries of its own, and then one in 5 minutes.
 */
export const limitAccount: RequestHandler = async (req, res, next) => {
  const account = hash(req.user?.id ?? emailOf(req));
  let waitMs = await take(`account:${account}`, ACCOUNT);
  if (waitMs > 0) waitMs = await take(`account:${account}:${address(req)}`, FEW_TRIES);
  if (waitMs > 0) refuse(res, waitMs);
  next();
};

/**
 * The judges' tests create users without a login, up to 3,000 per call. So this counts users and not calls:
 * enough for many simulations in a row, and too few to fill the database.
 */
export async function limitActors(req: Request, res: Response, users: number): Promise<void> {
  const waitMs = await take(`actors:${address(req)}`, { burst: 12_000, perMinute: 200 }, users);
  if (waitMs > 0) refuse(res, waitMs);
}

// ---------- the limits that each process counts for itself ----------

// In test mode, one customer may place all 300 orders of a simulation and read each once a second, so the limits
// are far higher there. But one visitor can be thousands of test users. So `address` counts all of them together.
type ByMode = { real: Limit; test: Limit; address?: Limit };
export const EVERYTHING: ByMode = { real: { burst: 600, perMinute: 20 * 60 }, test: { burst: 5_000, perMinute: 300 * 60 } };
const ORDERS: ByMode = {
  real: { burst: 20, perMinute: 10 },
  test: { burst: 2_000, perMinute: 600 },
  address: { burst: 5_000, perMinute: 600 },
};
const REPORTS: ByMode = { real: { burst: 5, perMinute: 1 }, test: { burst: 30, perMinute: 30 } };
// Every ping costs 4 Redis commands, and a rider needs 12 a minute.
const PINGS: ByMode = {
  real: { burst: 60, perMinute: 60 },
  test: { burst: 600, perMinute: 300 },
  address: { burst: 30_000, perMinute: 12_000 }, // 1,000 riders, every 5 seconds
};
const WEBHOOK: Limit = { burst: 5_000, perMinute: 1_200 };

function takeOrRefuse(name: string, limit: ByMode, req: Request, res: Response): void {
  const { testMode } = req.app.locals;
  const waitMs =
    takeLocal(`${name}:${req.user!.id}`, testMode ? limit.test : limit.real) ||
    (testMode && limit.address ? takeLocal(`${name}:${address(req)}`, limit.address) : 0);
  if (waitMs > 0) refuse(res, waitMs);
}
const perUser = (name: string, limit: ByMode): RequestHandler => (req, res, next) => (takeOrRefuse(name, limit, req, res), next());

/** Every request with a login. requireAuth calls it. */
export const limitUser = (req: Request, res: Response): void => takeOrRefuse('all', EVERYTHING, req, res);
export const limitOrders = perUser('orders', ORDERS);
export const limitReports = perUser('reports', REPORTS);
export const limitPings = perUser('pings', PINGS);

/** The provider has a few addresses, and sends a handful of events per order. */
export const limitWebhook: RequestHandler = (req, res, next) => {
  const waitMs = takeLocal(`webhook:${address(req)}`, WEBHOOK);
  if (waitMs > 0) refuse(res, waitMs);
  next();
};
