import { setTimeout as sleep } from 'node:timers/promises';
import { attempt, every, sweepOnce, workerIsSweeping } from '../modules/dispatch/sweep.turns.js';

type Options = { intervalMs?: number; restAfterMs?: number };

/**
 * Sweeps every second, never two at once. It rests when there was no job for 20 minutes, so that the
 * free database can sleep. That is longer than the 15 minutes after which ops hear about a waiting order.
 * While it rests, the API sweeps when riders ask for offers (see sweep.turns.ts).
 */
export function startSweeper({ intervalMs = 1_000, restAfterMs = 20 * 60_000 }: Options = {}) {
  const stopping = new AbortController();
  const signDue = every(10_000);
  let lastJob = Date.now(); // a restarted worker starts awake, and repairs things right away

  const loop = (async () => {
    while (!stopping.signal.aborted) {
      if (Date.now() - lastJob < restAfterMs) {
        if (signDue()) await attempt('Sign of life', workerIsSweeping);
        await sweepOnce();
      }
      await sleep(intervalMs, undefined, { signal: stopping.signal }).catch(() => {});
    }
  })();

  return {
    /** Call this for every job: something is going on. */
    wake: () => void (lastJob = Date.now()),
    /** Finishes the current sweep and stops. */
    stop: async () => {
      stopping.abort();
      await loop;
    },
  };
}
