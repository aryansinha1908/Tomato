import { waitUntil } from '@vercel/functions';
import { Router } from 'express';
import { currentUser, requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { validate } from '../../shared/validation.js';
import { enqueueDispatch } from './dispatch.queue.js';
import { offerParams } from './dispatch.schema.js';
import { acceptOffer, declineOffer, listOffers, stopWork } from './offer.service.js';
import { sweepIfNobodyElse } from './sweep.turns.js';

export type DispatchOptions = { backupSweep?: boolean };

/** After the response. If the job gets lost, the sweep finds the order within a second. */
const findNextRider = (orderId: string) =>
  waitUntil(enqueueDispatch(orderId).catch((err: Error) => console.error('Dispatch:', err.message)));

export function dispatchRoutes({ backupSweep = false }: DispatchOptions = {}) {
  const router = Router();
  const rider = requireRole('rider');

  router.get('/api/riders/:id/offers', requireAuth, rider, requireSelf, async (req, res) => {
    // Runs after the response. Without waitUntil, Vercel could freeze this process halfway through.
    if (backupSweep) waitUntil(sweepIfNobodyElse());
    res.json({ offers: await listOffers(currentUser(req).id) });
  });

  router.post('/api/riders/:id/offers/:offerId/accept', requireAuth, rider, requireSelf, async (req, res) => {
    const { offerId } = validate(offerParams, req.params);
    res.json(await acceptOffer(currentUser(req).id, offerId));
  });

  router.post('/api/riders/:id/offers/:offerId/decline', requireAuth, rider, requireSelf, async (req, res) => {
    const { offerId } = validate(offerParams, req.params);
    const orderId = await declineOffer(currentUser(req).id, offerId);
    if (orderId) findNextRider(orderId);
    res.status(204).end();
  });

  router.post('/api/riders/:id/offline', requireAuth, rider, requireSelf, async (req, res) => {
    for (const orderId of await stopWork(currentUser(req).id)) findNextRider(orderId);
    res.status(204).end();
  });

  return router;
}
