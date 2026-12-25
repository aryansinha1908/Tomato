import { Redis } from 'ioredis';
import { config } from '../config/index.js';

// After an outage, try again every second. By default ioredis waits longer after every failure.
const retryStrategy = (attempt: number) => Math.min(attempt * 100, 1_000);

// Connects on first use. If Redis is down, a command fails after 1.5 seconds instead of hanging.
export const redis = new Redis(config.REDIS_URL, { lazyConnect: true, commandTimeout: 1_500, retryStrategy });

// ioredis reconnects by itself; this only logs why it had to.
redis.on('error', (err: Error) => console.error('Redis:', err.message));

// For live tracking (see pubsub.ts): once a connection subscribes, it can't do anything else.
export const subscriber = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: null, retryStrategy });
subscriber.on('error', (err: Error) => console.error('Redis subscriber:', err.message));

/** For the worker: waiting for a job blocks the connection, so it needs its own, without a time limit. */
export function blockingRedis(): Redis {
  const client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, retryStrategy });
  client.on('error', (err: Error) => console.error('Worker Redis:', err.message));
  return client;
}
