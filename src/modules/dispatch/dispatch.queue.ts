import { Queue } from 'bullmq';
import { config } from '../../config/index.js';
import { redis } from '../../infra/redis.js';
import { onOrderChange } from '../orders/order.events.js';

// The to-do list between the API and the worker. A job may run twice or get lost: running one twice
// changes nothing, and the worker's sweep picks up whatever was lost.

export const QUEUE = 'dispatch';
export type Jobs = { dispatch: { orderId: string }; expire: { offerId: string }; wake: object };

// The job should never run before the database agrees that the time is up.
const EXPIRY_GRACE_MS = 250;

let queue: Queue | undefined;
function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE, {
      connection: redis,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 1_000 },
    });
    queue.on('error', (err) => console.error('Queue:', err.message));
  }
  return queue;
}

/** BullMQ waits for Redis to come back, however long it takes. Callers shouldn't have to. */
async function add<N extends keyof Jobs>(name: N, data: Jobs[N], delay = 0): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not accept the ${name} job in time`)), 1_000);
  });
  try {
    await Promise.race([getQueue().add(name, data, { delay }), tooSlow]);
  } catch (err) {
    // A queue whose first connection failed stays broken after Redis is back, so make a new one next time.
    const broken = queue;
    queue = undefined;
    broken?.close().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const enqueueDispatch = (orderId: string) => add('dispatch', { orderId });
export const enqueueExpiry = (offerId: string) => add('expire', { offerId }, config.OFFER_TTL_MS + EXPIRY_GRACE_MS);

/**
 * Looks for a rider as soon as an order is READY. A new order only wakes the worker up: from now on, somebody
 * has to watch it. The API calls this once, at startup.
 */
export const dispatchWhenReady = () =>
  onOrderChange((change) => {
    if (change.to === 'READY') return enqueueDispatch(change.orderId);
    return change.to === 'PLACED' ? add('wake', {}) : undefined;
  });
