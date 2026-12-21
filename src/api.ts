import app from './app.js';
import { config } from './env.js';
import { onShutdown } from './shutdown.js';

const server = app.listen(config.PORT, (err) => {
  if (err) {
    console.error('API could not start:', err.message);
    process.exit(1);
  }
  console.log(`API listening on http://localhost:${config.PORT}`);
});

onShutdown(() => new Promise((resolve) => server.close(() => resolve())));
