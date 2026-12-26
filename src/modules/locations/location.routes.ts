import { Router } from 'express';
import { currentUser, requireApproval, requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { limitPings } from '../../api/middleware/rate-limit.js';
import { ApiError } from '../../shared/errors.js';
import { validate } from '../../shared/validation.js';
import { locationBody } from './location.schema.js';
import { listRiders } from './location.service.js';
import { savePing } from './location.store.js';

export const locationRoutes = Router();

// Every rider sends this every 5 seconds, so it isn't saved in Postgres. Only approved riders may: the others
// get no offers, so in the search they would only stand in the way.
locationRoutes.post(
  '/api/riders/:id/location',
  requireAuth,
  requireRole('rider'),
  requireSelf,
  requireApproval,
  limitPings,
  async (req, res) => {
    const { lat, lng } = validate(locationBody, req.body);
    const saved = await savePing(currentUser(req).id, lat, lng, { check: !req.app.locals.testMode }).catch((err: Error) => {
      console.error('Ping not saved:', err.message);
      throw new ApiError(503, 'LOCATION_NOT_SAVED', 'Could not save the position. Send the next one as usual');
    });
    if (!saved) throw new ApiError(422, 'IMPOSSIBLE_JUMP', 'Nobody can have moved that far since your last position');
    res.status(204).end();
  },
);

locationRoutes.get('/api/riders', requireAuth, requireRole('admin'), async (_req, res) => {
  res.json({ riders: await listRiders() });
});
