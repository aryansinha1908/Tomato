import type { OrderStatus } from './order.schema.js';

export type OrderChange = {
  orderId: string;
  from: OrderStatus | null; // null: it was just placed
  to: OrderStatus;
  actorId: string | null;
  at: Date;
};
type Listener = (change: OrderChange) => unknown;

const listeners = new Set<Listener>();

/**
 * Run `fn` after every committed status change. Returns a function that stops it.
 * Dispatch listens for READY, live tracking for everything.
 */
export function onOrderChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/**
 * Called only after the transaction commits, so listeners never see a change that was undone.
 * A failing listener is logged and never fails the request: the change is already saved,
 * and the worker's sweep repairs anything a listener missed, such as a lost dispatch job.
 */
export async function emitOrderChange(change: OrderChange): Promise<void> {
  const results = await Promise.allSettled([...listeners].map(async (fn) => fn(change)));
  for (const r of results) {
    if (r.status === 'rejected') console.error(`Order ${change.orderId} listener failed:`, r.reason);
  }
}
