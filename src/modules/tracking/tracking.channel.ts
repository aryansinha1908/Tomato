import { redis } from '../../infra/redis.js';
import { onOrderChange } from '../orders/order.events.js';

export const orderChannel = (orderId: string) => `order:${orderId}`;

/**
 * Tells open streams that something about this order changed. It doesn't say what: they read that
 * from Postgres. If Redis is down, they notice at their next heartbeat instead.
 */
export async function announceOrder(orderId: string): Promise<void> {
  await redis.publish(orderChannel(orderId), '').catch((err: Error) => console.error('Tracking:', err.message));
}

/** Announces every status change. The API calls this once, at startup. Nobody can watch an order that was just placed. */
export const announceOrderChanges = () => onOrderChange((change) => (change.from ? announceOrder(change.orderId) : undefined));
