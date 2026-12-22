import { expect, onTestFinished } from 'vitest';
import { readEvents } from '../../scripts/sse.js';
import type { TrackEvent } from '../../src/modules/tracking/tracking.schema.js';

type Seen = TrackEvent & { id: string | undefined };

/** Opens a tracking stream and collects its events in the background. */
export async function openStream(url: string, token: string, headers: Record<string, string> = {}) {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, ...headers }, signal: stop.signal });
  const events: Seen[] = [];
  let ended = false;
  void (async () => {
    for await (const e of readEvents(res)) {
      const data = JSON.parse(e.data) as TrackEvent;
      expect(e.event).toBe(data.type);
      events.push({ ...data, id: e.id });
    }
    ended = true;
  })().catch(() => {}); // the test closed it
  return {
    res,
    events,
    close: () => stop.abort(),
    types: () => events.map((e) => (e.type === 'status' ? e.status : e.type)),
    /** Waits for an event that matches, and returns it. */
    async next(match: (e: Seen) => boolean, timeout = 5_000): Promise<Seen> {
      await expect.poll(() => events.some(match), { timeout, interval: 10 }).toBe(true);
      return events.find(match)!;
    },
    ended: (timeout = 5_000) => expect.poll(() => ended, { timeout, interval: 10 }).toBe(true),
  };
}
