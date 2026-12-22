import { Router } from 'express';
import { currentUser, requireAuth } from '../../api/middleware/auth.js';
import { idParams, validate } from '../../shared/validation.js';
import { isOver, loadTracked, track } from './tracking.service.js';

export type TrackingOptions = { heartbeatMs?: number; maxMs?: number };

/** Vercel cuts a response after 5 minutes. Ending it ourselves at 4.5 lets the client reconnect cleanly. */
export function trackingRoutes({ heartbeatMs = 15_000, maxMs = 270_000 }: TrackingOptions = {}) {
  const router = Router();

  router.get('/api/orders/:id/track', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    const order = await loadTracked(currentUser(req), id); // throws a normal 403 or 404

    // A client reconnecting after the last event would do so forever. In SSE, 204 means "stop".
    if (isOver(order) && req.get('last-event-id') === order.lastEvent) {
      res.status(204).end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', // tells proxies not to collect events before passing them on
    });
    res.write('retry: 1000\n\n'); // reconnect after a second

    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      await track(
        order,
        {
          send: (event, eventId) =>
            res.write(`${eventId ? `id: ${eventId}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
          heartbeat: () => res.write(': still here\n\n'),
        },
        AbortSignal.any([gone.signal, AbortSignal.timeout(maxMs)]),
        heartbeatMs,
      );
    } catch (err) {
      // Too late for an error response. The client reconnects and gets a fresh snapshot.
      console.error(`Tracking ${id}:`, err);
    }
    res.end();
  });

  return router;
}
