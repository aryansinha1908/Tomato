import { waitUntil } from '@vercel/functions';
import type { RequestHandler } from 'express';
import { pool } from '../../infra/postgres.js';
import { redis } from '../../infra/redis.js';
import { forgetOldLogouts } from '../auth/auth.service.js';
import { deleteUnusedActors } from '../eval/eval.service.js';
import { forgetSilentRiders } from '../locations/location.store.js';
import { forgetOldAddresses } from '../orders/privacy.js';
import { repairSlots, sweep } from './sweep.js';

// Who sweeps, and when. Normally the worker does, once a second. When no worker is sweeping, because it
// is resting, crashed or out of its free hours, the API does it whenever it gets a request.
//
// The key below only avoids double work. If both sweep at once, nothing goes wrong: Postgres decides.
const SWEEPING = 'sweep:by'; // exists while someone is sweeping
const SWEPT = 'sweep:done'; // exists for a while after the API did
const HOLD_MS = 30_000;
const PAUSE_MS = 1_000;

/** Returns a function that says yes on the first call, then at most once per `everyMs`. */
export function every(everyMs: number): () => boolean {
  let last = -Infinity;
  return () => {
    if (Date.now() - last < everyMs) return false;
    last = Date.now();
    return true;
  };
}

/** Logs a failure and goes on. The database may be restarting, and the next round tries again. */
export async function attempt(name: string, task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch (err) {
    console.error(`${name} failed, will retry:`, (err as Error).message);
  }
}

/** For /health: is someone sweeping, or did in the last 30 seconds? */
export const someoneSweeps = async () => (await redis.exists(SWEEPING, SWEPT)) > 0;

/** The worker repeats this well within HOLD_MS. If it dies, the API takes over once the key runs out. */
export const workerIsSweeping = () => redis.set(SWEEPING, 'worker', 'PX', HOLD_MS);

const thoroughDue = every(30_000);
const cleanupDue = every(60_000);
const hourlyDue = every(60 * 60_000);

export async function sweepOnce(): Promise<void> {
  await attempt('Sweep', () => sweep({ thorough: thoroughDue() }));
  if (cleanupDue()) {
    await attempt('Cleanup', forgetSilentRiders);
    await attempt('Checking slots', repairSlots);
  }
  if (hourlyDue()) {
    await attempt('Forgetting old addresses', () => forgetOldAddresses(pool));
    await attempt('Forgetting old logouts', () => forgetOldLogouts(pool));
    await attempt('Deleting unused test accounts', () => deleteUnusedActors(pool));
  }
}

const apiTurnDue = every(PAUSE_MS);

/** For the API. Never throws, and costs one Redis command a second at most while a worker is sweeping. */
export async function sweepIfNobodyElse(): Promise<void> {
  if (!apiTurnDue()) return;
  await attempt('Backup sweep', async () => {
    if ((await redis.set(SWEEPING, 'api', 'PX', HOLD_MS, 'NX')) !== 'OK') return;
    try {
      await sweepOnce();
    } finally {
      // The next turn is open to every API process.
      await redis.pipeline().pexpire(SWEEPING, PAUSE_MS).set(SWEPT, 'api', 'PX', HOLD_MS).exec();
    }
  });
}

/**
 * Any request will do: without a worker, visitors keep the safety net going. Nobody waits for it. waitUntil,
 * because Vercel could otherwise freeze this process halfway through.
 */
export const keepSweeping: RequestHandler = (_req, _res, next) => {
  waitUntil(sweepIfNobodyElse());
  next();
};
