import type { Express } from 'express';
import { createApp } from './api/app.js';
import { config } from './config/index.js';
import { dispatchWhenReady } from './modules/dispatch/dispatch.queue.js';

// Vercel looks for an Express app in this exact file and runs what it exports.
// Locally, src/api/main.ts starts the same app on a port.
dispatchWhenReady();
const app: Express = createApp({ evalHooks: config.EVAL_HOOKS_ENABLED });

export default app;
