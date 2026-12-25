import { Router } from 'express';
import { currentUser, requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { limitPings } from '../../api/middleware/rate-limit.js';
import { ApiError } from '../../shared/errors.js';
import { validate } from '../../shared/validation.js';
import { locationBody } from './location.schema.js';
import { listRiders } from './location.service.js';
import { canHaveMoved, lastPosition, savePing } from './location.store.js';

export const locationRoutes = Router();

// Every rider sends this every 5 seconds, so it isn't saved in Postgres.
locationRoutes.post(
  '/api/riders/:id/location',
  requireAuth,
  requireRole('rider'),
  requireSelf,
  limitPings,
  async (req, res) => {
    const { lat, lng } = validate(locationBody, req.body);
    const rider = currentUser(req).id;
    try {
      // Test riders drive many times faster than real ones, and may jump, so this is only for real ones.
      const last = req.app.locals.testMode ? null : await lastPosition(rider);
      if (last && !canHaveMoved(last, { lat, lng })) {
        throw new ApiError(422, 'IMPOSSIBLE_JUMP', 'Nobody can have moved that far since your last position');
      }
      await savePing(rider, lat, lng);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      console.error('Ping not saved:', (err as Error).message);
      throw new ApiError(503, 'LOCATION_NOT_SAVED', 'Could not save the position. Send the next one as usual');
    }
    res.status(204).end();
  },
);

locationRoutes.get('/api/riders', requireAuth, requireRole('admin'), async (_req, res) => {
  res.json({ riders: await listRiders() });
});
