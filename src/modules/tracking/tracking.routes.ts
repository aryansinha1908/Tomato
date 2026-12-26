import { Router } from 'express';
import { currentUser, requireAuth, requireAuthOrTicket } from '../../api/middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { idParams, validate } from '../../shared/validation.js';
import { checkAccess } from '../auth/access.js';
import { signTicket } from '../auth/token.js';
import { isOver, loadTracked, track } from './tracking.service.js';

export type TrackingOptions = { heartbeatMs?: number; maxMs?: number };

// Every open stream costs memory and a query every few seconds, so there is a limit per process.
const MAX_PER_ORDER = 10; // of one user
const MAX_PER_USER = { real: 30, test: 1_000 }; // a simulation may watch all of its orders with one customer
const MAX_UNREAD_BYTES = 1_000_000;
type Stream = { orderId: string; end: () => void };
const streams = new Map<string, Set<Stream>>(); // by user, the oldest first

/** Ends the oldest one instead of refusing the new one. It may be a view that was closed without telling us. */
function makeRoom(mine: Set<Stream>, orderId: string, max: number): void {
  const same = [...mine].filter((s) => s.orderId === orderId);
  const oldest = same.length >= MAX_PER_ORDER ? same[0] : mine.size >= max ? [...mine][0] : undefined;
  if (!oldest) return;
  mine.delete(oldest);
  oldest.end();
}

/** Vercel cuts a response after 5 minutes. Ending it ourselves at 4.5 lets the client reconnect cleanly. */
export function trackingRoutes({ heartbeatMs = 15_000, maxMs = 270_000 }: TrackingOptions = {}) {
  const router = Router();

  // For browsers: EventSource can't send a token, so it gets a ticket for this one order in its URL.
  router.post('/api/orders/:id/track/ticket', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    const user = currentUser(req);
    await loadTracked(user, id); // throws a normal 403 or 404
    const ticket = signTicket(user, req.login!, id);
    res.status(201).json({ ticket, url: `/api/orders/${id}/track?ticket=${ticket}`, expires_in: 3_600 });
  });

  router.get('/api/orders/:id/track', requireAuthOrTicket, async (req, res) => {
    const { id } = validate(idParams, req.params);
    const order = await loadTracked(currentUser(req), id); // throws a normal 403 or 404

    // A client reconnecting after the last event would do so forever. In SSE, 204 means "stop".
    if (isOver(order) && req.get('last-event-id') === order.lastEvent) {
      res.status(204).end();
      return;
    }

    if (res.destroyed) return; // they left while we were looking

    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const user = currentUser(req);
    const mine = streams.get(user.id) ?? new Set();
    streams.set(user.id, mine);
    makeRoom(mine, id, req.app.locals.testMode ? MAX_PER_USER.test : MAX_PER_USER.real);
    // Ended to make room: it may come back, but not at once, or the open views would throw each other out forever.
    const stream = { orderId: id, end: () => (res.write('retry: 60000\n\n'), gone.abort()) };
    mine.add(stream);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no', // tells proxies not to collect events before passing them on
    });
    res.write('retry: 1000\n\n'); // reconnect after a second

    try {
      await track(
        order,
        {
          send: (event, eventId) => {
            res.write(`${eventId ? `id: ${eventId}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            // They stopped reading, and everything unread is kept in our memory. They can reconnect.
            if (res.writableLength > MAX_UNREAD_BYTES) res.destroy();
          },
          heartbeat: async () => {
            await checkAccess(user.id, req.login!, req.app.locals.testMode); // logged out or blocked: this view ends too
            res.write(': still here\n\n');
          },
        },
        AbortSignal.any([gone.signal, AbortSignal.timeout(maxMs)]),
        heartbeatMs,
      );
    } catch (err) {
      // Too late for an error response. The client reconnects and gets a fresh snapshot.
      if (!(err instanceof ApiError)) console.error(`Tracking ${id}:`, err);
    } finally {
      mine.delete(stream);
      if (!mine.size && streams.get(user.id) === mine) streams.delete(user.id);
    }
    res.end();
  });

  return router;
}
