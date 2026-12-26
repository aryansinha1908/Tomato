import { setTimeout as sleep } from 'node:timers/promises';
import { hasOpenOrders } from '../modules/dispatch/sweep.js';
import { attempt, every, sweepOnce, workerIsSweeping } from '../modules/dispatch/sweep.turns.js';

type Options = { intervalMs?: number; restAfterMs?: number; lookMs?: number };

/**
 * Sweeps every second, never two at once. It rests when there was no job for 20 minutes and no order is
 * unfinished, so that the free database can sleep. Every new order wakes it up. Should that message get lost,
 * it still looks every 6 hours, which is also when old addresses are forgotten on quiet days.
 */
export function startSweeper({ intervalMs = 1_000, restAfterMs = 20 * 60_000, lookMs = 6 * 60 * 60_000 }: Options = {}) {
  const stopping = new AbortController();
  const signDue = every(10_000);
  let lastJob = Date.now(); // a restarted worker starts awake, and repairs things right away
  let restingSince: number | null = null;

  const wake = () => {
    lastJob = Date.now();
    restingSince = null;
  };
  const stayOrRest = async () => {
    const before = lastJob;
    if (await hasOpenOrders().catch(() => true)) wake(); // and ask again later
    else if (lastJob === before) restingSince = Date.now(); // otherwise an order was placed while we asked
  };

  const loop = (async () => {
    while (!stopping.signal.aborted) {
      if (restingSince === null && Date.now() - lastJob >= restAfterMs) await stayOrRest();
      if (restingSince === null) {
        if (signDue()) await attempt('Sign of life', workerIsSweeping);
        await sweepOnce();
      } else if (Date.now() - restingSince >= lookMs) {
        await sweepOnce();
        await stayOrRest();
      }
      await sleep(intervalMs, undefined, { signal: stopping.signal }).catch(() => {});
    }
  })();

  return {
    /** Call this for every job: something is going on. */
    wake,
    /** Finishes the current sweep and stops. */
    stop: async () => {
      stopping.abort();
      await loop;
    },
  };
}
