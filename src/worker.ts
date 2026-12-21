import { pool } from './db.js';
import { redis } from './redis.js';
import { onShutdown } from './shutdown.js';

// Background process, separate from the API. Dispatch jobs are added here in M4.
onShutdown(async () => {});

await Promise.all([pool.query('SELECT 1'), redis.ping()]);
console.log('Worker connected. No jobs yet.');
