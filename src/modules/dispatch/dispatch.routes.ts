import { Router } from 'express';
import { currentUser, requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { validate } from '../../shared/validation.js';
import { offerParams } from './dispatch.schema.js';
import { acceptOffer, listOffers } from './offer.service.js';

export const dispatchRoutes = Router();
const rider = requireRole('rider');

dispatchRoutes.get('/api/riders/:id/offers', requireAuth, rider, requireSelf, async (req, res) => {
  res.json({ offers: await listOffers(currentUser(req).id) });
});

dispatchRoutes.post('/api/riders/:id/offers/:offerId/accept', requireAuth, rider, requireSelf, async (req, res) => {
  const { offerId } = validate(offerParams, req.params);
  res.json(await acceptOffer(currentUser(req).id, offerId));
});
