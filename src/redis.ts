import { Redis } from 'ioredis';
import { config } from './env.js';

export const redis = new Redis(config.REDIS_URL);

// ioredis reconnects by itself; this only logs why it had to.
redis.on('error', (err: Error) => console.error('Redis:', err.message));
