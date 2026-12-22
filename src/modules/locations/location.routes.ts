import { Router } from 'express';
import { currentUser, requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { validate } from '../../shared/validation.js';
import { locationBody } from './location.schema.js';
import { listRiders } from './location.service.js';
import { savePing } from './location.store.js';

export const locationRoutes = Router();

// Every rider sends this every 5 seconds, so it never touches Postgres.
locationRoutes.post(
  '/api/riders/:id/location',
  requireAuth,
  requireRole('rider'),
  requireSelf,
  async (req, res) => {
    const { lat, lng } = validate(locationBody, req.body);
    try {
      await savePing(currentUser(req).id, lat, lng);
    } catch (err) {
      console.error('Ping not saved:', (err as Error).message);
      throw new ApiError(503, 'LOCATION_NOT_SAVED', 'Could not save the position. Send the next one as usual');
    }
    res.status(204).end();
  },
);

locationRoutes.get('/api/riders', requireAuth, requireRole('admin'), async (_req, res) => {
  res.json({ riders: await listRiders() });
});
