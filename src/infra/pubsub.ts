import { subscriber } from './redis.js';

// Live messages between processes. A ping can reach one API process while the customer's stream is
// open on another. All streams in a process share one Redis connection and are sorted out here.
// Messages can get lost, so nothing may depend on receiving every one.

type Handler = (message: string) => void;
const channels = new Map<string, Set<Handler>>();

subscriber.on('message', (channel: string, message: string) => {
  for (const handler of channels.get(channel) ?? []) handler(message);
});

/**
 * Calls `handler` for every message on the channel, and `onActive` once Redis has confirmed: messages
 * before that moment are missed. Doesn't wait. If Redis is down, it takes effect when Redis is back.
 * Returns a function that stops it.
 */
export function subscribe(channel: string, handler: Handler, onActive = () => {}): () => void {
  const handlers = channels.get(channel) ?? new Set();
  channels.set(channel, handlers.add(handler));
  subscriber.subscribe(channel).then(onActive, (err: Error) => console.error('Subscribe:', err.message));

  return () => {
    handlers.delete(handler);
    if (handlers.size || channels.get(channel) !== handlers) return;
    channels.delete(channel);
    subscriber.unsubscribe(channel).catch(() => {});
  };
}
