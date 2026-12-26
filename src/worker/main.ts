import { Worker, type Job } from 'bullmq';
import { pool } from '../infra/postgres.js';
import { blockingRedis, redis } from '../infra/redis.js';
import { onShutdown } from '../infra/shutdown.js';
import { QUEUE, type Jobs } from '../modules/dispatch/dispatch.queue.js';
import { dispatch, expire } from '../modules/dispatch/dispatch.service.js';
import { announceOrderChanges } from '../modules/tracking/tracking.channel.js';
import { startSweeper } from './sweeper.js';

// Background process, separate from the API: finds riders for READY orders.
await Promise.all([pool.query('SELECT 1'), redis.ping()]);

announceOrderChanges(); // the sweep cancels orders that go nowhere, and open live views should show it
const sweeper = startSweeper();
const connection = blockingRedis();
const worker = new Worker(
  QUEUE,
  async (job: Job) => {
    sweeper.wake(); // for a job named "wake", that is all
    if (job.name === 'dispatch') await dispatch((job.data as Jobs['dispatch']).orderId);
    else if (job.name === 'expire') await expire((job.data as Jobs['expire']).offerId);
    else if (job.name !== 'wake') throw new Error(`Unknown job: ${job.name}`);
  },
  // drainDelay: how long to wait before asking an empty queue again. New jobs still arrive at once.
  // The default of 5 seconds would use up most of the free Redis quota while idle.
  { connection, concurrency: 10, drainDelay: 60 },
);
worker.on('error', (err) => console.error('Worker:', err.message));
// No retry needed: the sweep finds the order or offer in Postgres within a second or two.
worker.on('failed', (job, err) => console.error(`Job ${job?.name} failed:`, err.message));

console.log('Worker running');

onShutdown(async () => {
  await Promise.all([worker.close(), sweeper.stop()]); // finishes current jobs first
  connection.disconnect();
});
