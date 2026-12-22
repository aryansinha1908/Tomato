import { config } from '../config/index.js';
import { onShutdown } from '../infra/shutdown.js';
import app from '../server.js';

const server = app.listen(config.PORT, (err) => {
  if (err) {
    console.error('API could not start:', err.message);
    process.exit(1);
  }
  console.log(`API listening on http://localhost:${config.PORT}`);
});

onShutdown(async () => {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Tracking streams stay open for minutes. Their apps reconnect, so don't wait for them.
  setTimeout(() => server.closeAllConnections(), 3_000).unref();
  await closed;
});
