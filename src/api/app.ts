import express from 'express';
import { docsRoutes } from '../docs/docs.routes.js';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { dispatchRoutes } from '../modules/dispatch/dispatch.routes.js';
import { keepSweeping } from '../modules/dispatch/sweep.turns.js';
import { evalRoutes } from '../modules/eval/eval.routes.js';
import { healthRoutes } from '../modules/health/health.routes.js';
import { locationRoutes } from '../modules/locations/location.routes.js';
import { opsRoutes } from '../modules/ops/ops.routes.js';
import { orderRoutes } from '../modules/orders/order.routes.js';
import { paymentRoutes } from '../modules/payments/payment.routes.js';
import { restaurantRoutes } from '../modules/restaurants/restaurant.routes.js';
import { supportRoutes, type SupportOptions } from '../modules/support/support.routes.js';
import { trackingRoutes, type TrackingOptions } from '../modules/tracking/tracking.routes.js';
import { playgroundRoutes } from '../playground/playground.routes.js';
import { repairText } from '../shared/text.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { commonHeaders } from './middleware/headers.js';

declare module 'express-serve-static-core' {
  interface Locals {
    testMode: boolean;
  }
}

type AppOptions = {
  evalHooks: boolean;
  backupSweep?: boolean; // on the live site: sweeps when no worker does
  tracking?: TrackingOptions;
  support?: SupportOptions;
};

export function createApp({ evalHooks, backupSweep = false, tracking, support }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // req.ip: Vercel's proxy writes the caller's address into X-Forwarded-For
  app.locals.testMode = evalHooks; // read by the limits, the rules for new accounts and other checks
  app.use(commonHeaders);
  if (backupSweep) app.use('/api', keepSweeping);
  app.use(paymentRoutes); // before express.json(): it needs the exact bytes that were signed
  app.use(express.json({ reviver: repairText }));

  app.use(healthRoutes({ backupSweep }));
  app.use(docsRoutes({ evalHooks }));
  app.use(authRoutes);
  app.use(orderRoutes({ evalHooks }));
  app.use(restaurantRoutes);
  app.use(locationRoutes);
  app.use(dispatchRoutes());
  app.use(trackingRoutes(tracking));
  app.use(supportRoutes(support));
  app.use(opsRoutes);
  if (evalHooks) app.use(evalRoutes, playgroundRoutes);

  // Last: anything unmatched is a 404, and every error passes through one handler.
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
