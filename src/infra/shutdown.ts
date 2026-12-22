import { pool } from './postgres.js';
import { redis } from './redis.js';

// Hosts send SIGTERM before stopping a process. Finish current work, then exit.
export function onShutdown(stop: () => Promise<void>) {
  let stopping = false;
  const handler = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref(); // don't hang forever
    await stop();
    redis.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
