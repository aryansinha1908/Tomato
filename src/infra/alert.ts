import { waitUntil } from '@vercel/functions';
import { config } from '../config/index.js';

// One caller mustn't be able to flood the chat. Everything is also in the log and on the list of problems.
const MAX_PER_10_MIN = 20;
let window = { start: 0, sent: 0 };

/** Tells a person that something needs them: always in the log, and in a chat if ALERT_WEBHOOK_URL is set. */
export function alertOps(message: string): void {
  console.error('ALERT:', message);
  if (!config.ALERT_WEBHOOK_URL) return;
  if (Date.now() - window.start > 10 * 60_000) window = { start: Date.now(), sent: 0 };
  if (++window.sent > MAX_PER_10_MIN) return;
  const text = window.sent < MAX_PER_10_MIN ? message : `${message}. There is more: see the list of problems`;
  const sent = fetch(config.ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, content: text }), // Slack reads `text`, Discord reads `content`
    signal: AbortSignal.timeout(5_000),
  }).then(
    (res) => void (res.ok || console.error('Alert not delivered: HTTP', res.status)),
    (err: Error) => console.error('Alert not delivered:', err.message),
  );
  waitUntil(sent); // Vercel may freeze the process after the response, so ask it to wait for this
}
