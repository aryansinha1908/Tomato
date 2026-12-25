import { pool } from '../../infra/postgres.js';
import { redis } from '../../infra/redis.js';
import { forgetSilentRiders } from '../locations/location.store.js';
import { forgetOldAddresses } from '../orders/privacy.js';
import { repairSlots, sweep } from './sweep.js';

// Who sweeps, and when. Normally the worker does, once a second. When no worker is sweeping, because it
// is resting, crashed or out of its free hours, the API does it whenever riders ask for offers.
//
// The key below only avoids double work. If both sweep at once, nothing goes wrong: Postgres decides.
const SWEEPING = 'sweep:by'; // exists while someone is sweeping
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

/** For /health. */
export const someoneSweeps = async () => (await redis.exists(SWEEPING)) === 1;

/** The worker repeats this well within HOLD_MS. If it dies, the API takes over once the key runs out. */
export const workerIsSweeping = () => redis.set(SWEEPING, 'worker', 'PX', HOLD_MS);

const longWaitsDue = every(30_000);
const cleanupDue = every(60_000);
const privacyDue = every(60 * 60_000);

export async function sweepOnce(): Promise<void> {
  await attempt('Sweep', () => sweep({ longWaits: longWaitsDue() }));
  if (cleanupDue()) {
    await attempt('Cleanup', forgetSilentRiders);
    await attempt('Checking slots', repairSlots);
  }
  if (privacyDue()) await attempt('Forgetting old addresses', () => forgetOldAddresses(pool));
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
      await redis.pexpire(SWEEPING, PAUSE_MS); // the next turn is open to every API process
    }
  });
}
