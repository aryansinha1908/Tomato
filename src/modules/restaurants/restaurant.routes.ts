import { type RequestHandler, Router } from 'express';
import { currentUser, requireAuth, requireOwnAccount, requireRole, requireSelf } from '../../api/middleware/auth.js';
import { idParams, validate } from '../../shared/validation.js';
import { dishParams, menuItemBody, menuItemChange, restaurantChange, restaurantQuery } from './restaurant.schema.js';
import {
  addMenuItem,
  changeMenuItem,
  changeRestaurant,
  getRestaurant,
  listMenu,
  listRestaurants,
  removeMenuItem,
} from './restaurant.service.js';

export const restaurantRoutes = Router();

restaurantRoutes.get('/api/restaurants', requireAuth, async (req, res) => {
  res.json(await listRestaurants(validate(restaurantQuery, req.query), req.app.locals.testMode));
});

restaurantRoutes.get('/api/restaurants/:id', requireAuth, async (req, res) => {
  res.json(await getRestaurant(validate(idParams, req.params).id, currentUser(req)));
});

restaurantRoutes.get('/api/restaurants/:id/menu', requireAuth, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json({ items: await listMenu(id, currentUser(req)) });
});

// A restaurant edits only itself and its own menu.
const owner: RequestHandler[] = [requireAuth, requireRole('restaurant'), requireSelf];

restaurantRoutes.patch('/api/restaurants/:id', ...owner, requireOwnAccount, async (req, res) => {
  res.json(await changeRestaurant(currentUser(req), validate(restaurantChange, req.body), req.app.locals.testMode));
});

restaurantRoutes.post('/api/restaurants/:id/menu', ...owner, async (req, res) => {
  res.status(201).json(await addMenuItem(currentUser(req).id, validate(menuItemBody, req.body)));
});

restaurantRoutes.patch('/api/restaurants/:id/menu/:dishId', ...owner, requireOwnAccount, async (req, res) => {
  const { id, dishId } = validate(dishParams, req.params);
  res.json(await changeMenuItem(id, dishId, validate(menuItemChange, req.body)));
});

restaurantRoutes.delete('/api/restaurants/:id/menu/:dishId', ...owner, requireOwnAccount, async (req, res) => {
  const { id, dishId } = validate(dishParams, req.params);
  await removeMenuItem(id, dishId);
  res.status(204).end();
});
