import { setTimeout as sleep } from 'node:timers/promises';
import { hasOpenOrders } from '../modules/dispatch/sweep.js';
import { attempt, every, sweepOnce, workerIsSweeping } from '../modules/dispatch/sweep.turns.js';

type Options = { intervalMs?: number; restAfterMs?: number };

/**
 * Sweeps every second, never two at once. It rests when there was no job for 20 minutes and no order is
 * open, so that the free database can sleep. Orders can't stay open forever: the sweep gives up on them.
 * While it rests, the API sweeps when riders ask for offers (see sweep.turns.ts).
 */
export function startSweeper({ intervalMs = 1_000, restAfterMs = 20 * 60_000 }: Options = {}) {
  const stopping = new AbortController();
  const signDue = every(10_000);
  let lastJob = Date.now(); // a restarted worker starts awake, and repairs things right away
  let resting = false;

  const loop = (async () => {
    while (!stopping.signal.aborted) {
      if (!resting && Date.now() - lastJob >= restAfterMs) {
        if (await hasOpenOrders().catch(() => true)) lastJob = Date.now(); // stay, and ask again later
        else resting = true;
      }
      if (!resting) {
        if (signDue()) await attempt('Sign of life', workerIsSweeping);
        await sweepOnce();
      }
      await sleep(intervalMs, undefined, { signal: stopping.signal }).catch(() => {});
    }
  })();

  return {
    /** Call this for every job: something is going on. */
    wake: () => {
      lastJob = Date.now();
      resting = false;
    },
    /** Finishes the current sweep and stops. */
    stop: async () => {
      stopping.abort();
      await loop;
    },
  };
}
