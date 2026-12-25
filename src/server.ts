import type { Express } from 'express';
import { createApp } from './api/app.js';
import { config } from './config/index.js';
import { dispatchWhenReady } from './modules/dispatch/dispatch.queue.js';
import { announceOrderChanges } from './modules/tracking/tracking.channel.js';

// Vercel looks for an Express app in this exact file and runs what it exports.
// Locally, src/api/main.ts starts the same app on a port.
if (config.EVAL_HOOKS_ENABLED) {
  console.warn('TEST MODE: anyone can create users and get their tokens, and every new account is approved. Never use it for real orders.');
}
dispatchWhenReady();
announceOrderChanges();
const app: Express = createApp({ evalHooks: config.EVAL_HOOKS_ENABLED, dispatch: { backupSweep: true } });

export default app;
