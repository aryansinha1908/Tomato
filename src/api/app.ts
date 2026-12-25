import express from 'express';
import { docsRoutes } from '../docs/docs.routes.js';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { type DispatchOptions, dispatchRoutes } from '../modules/dispatch/dispatch.routes.js';
import { evalRoutes } from '../modules/eval/eval.routes.js';
import { healthRoutes } from '../modules/health/health.routes.js';
import { locationRoutes } from '../modules/locations/location.routes.js';
import { orderRoutes } from '../modules/orders/order.routes.js';
import { paymentRoutes } from '../modules/payments/payment.routes.js';
import { restaurantRoutes } from '../modules/restaurants/restaurant.routes.js';
import { supportRoutes, type SupportOptions } from '../modules/support/support.routes.js';
import { trackingRoutes, type TrackingOptions } from '../modules/tracking/tracking.routes.js';
import { playgroundRoutes } from '../playground/playground.routes.js';
import { errorHandler, notFound } from './middleware/errors.js';

type AppOptions = {
  evalHooks: boolean;
  dispatch?: DispatchOptions;
  tracking?: TrackingOptions;
  support?: SupportOptions;
};

export function createApp({ evalHooks, dispatch, tracking, support }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // req.ip: Vercel's proxy writes the caller's address into X-Forwarded-For
  app.use(paymentRoutes); // before express.json(): it needs the exact bytes that were signed
  app.use(express.json());

  app.use(healthRoutes);
  app.use(docsRoutes({ evalHooks }));
  app.use(authRoutes);
  app.use(orderRoutes({ evalHooks }));
  app.use(restaurantRoutes);
  app.use(locationRoutes);
  app.use(dispatchRoutes(dispatch));
  app.use(trackingRoutes(tracking));
  app.use(supportRoutes(support));
  if (evalHooks) app.use(evalRoutes, playgroundRoutes);

  // Last: anything unmatched is a 404, and every error passes through one handler.
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
