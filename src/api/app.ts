import express from 'express';
import { docsRoutes } from '../docs/docs.routes.js';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { evalRoutes } from '../modules/eval/eval.routes.js';
import { healthRoutes } from '../modules/health/health.routes.js';
import { orderRoutes } from '../modules/orders/order.routes.js';
import { restaurantRoutes } from '../modules/restaurants/restaurant.routes.js';
import { errorHandler, notFound } from './middleware/errors.js';

export function createApp({ evalHooks }: { evalHooks: boolean }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  app.use(healthRoutes);
  app.use(docsRoutes({ evalHooks }));
  app.use(authRoutes);
  app.use(orderRoutes({ evalHooks }));
  app.use(restaurantRoutes);
  if (evalHooks) app.use(evalRoutes);

  // Last: anything unmatched is a 404, and every error passes through one handler.
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
