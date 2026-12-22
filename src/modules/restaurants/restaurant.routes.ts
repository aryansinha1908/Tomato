import { Router } from 'express';
import { requireAuth, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { idParams, validate } from '../../shared/validation.js';
import { menuItemBody } from './restaurant.schema.js';
import { addMenuItem, listMenu, listRestaurants } from './restaurant.service.js';

export const restaurantRoutes = Router();

restaurantRoutes.get('/api/restaurants', requireAuth, async (_req, res) => {
  res.json({ restaurants: await listRestaurants() });
});

restaurantRoutes.get('/api/restaurants/:id/menu', requireAuth, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json({ items: await listMenu(id) });
});

// A restaurant edits only its own menu.
restaurantRoutes.post(
  '/api/restaurants/:id/menu',
  requireAuth,
  requireRole('restaurant'),
  requireSelf,
  async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.status(201).json(await addMenuItem(id, validate(menuItemBody, req.body)));
  },
);
