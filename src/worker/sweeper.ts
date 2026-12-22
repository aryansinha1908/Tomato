import { setTimeout as sleep } from 'node:timers/promises';
import { sweep } from '../modules/dispatch/sweep.js';
import { forgetSilentRiders } from '../modules/locations/location.store.js';

/** Sweeps every second, never two at once. Returns a function that finishes the current one and stops. */
export function startSweeper(intervalMs = 1_000): () => Promise<void> {
  const stop = new AbortController();

  const attempt = async (name: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (err) {
      console.error(`${name} failed, will retry:`, (err as Error).message); // the database may be restarting
    }
  };

  const loop = (async () => {
    // Everything runs on the first tick, so a restarted worker repairs things right away.
    for (let tick = 0; !stop.signal.aborted; tick++) {
      await attempt('Sweep', () => sweep({ longWaits: tick % 30 === 0 }));
      if (tick % 60 === 0) await attempt('Cleanup', forgetSilentRiders);
      await sleep(intervalMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();

  return async () => {
    stop.abort();
    await loop;
  };
}
