import { createApp } from './app.js';
import { config } from '../config/index.js';
import { onShutdown } from '../infra/shutdown.js';

const app = createApp({ evalHooks: config.EVAL_HOOKS_ENABLED });
const server = app.listen(config.PORT, (err) => {
  if (err) {
    console.error('API could not start:', err.message);
    process.exit(1);
  }
  console.log(`API listening on http://localhost:${config.PORT}`);
});

onShutdown(() => new Promise((resolve) => server.close(() => resolve())));
