import { waitUntil } from '@vercel/functions';
import { config } from '../config/index.js';

/** Tells a person that something needs them: always in the log, and in a chat if ALERT_WEBHOOK_URL is set. */
export function alertOps(message: string): void {
  console.error('ALERT:', message);
  if (!config.ALERT_WEBHOOK_URL) return;
  const sent = fetch(config.ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: message, content: message }), // Slack reads `text`, Discord reads `content`
    signal: AbortSignal.timeout(5_000),
  }).then(
    (res) => void (res.ok || console.error('Alert not delivered: HTTP', res.status)),
    (err: Error) => console.error('Alert not delivered:', err.message),
  );
  waitUntil(sent); // Vercel may freeze the process after the response, so ask it to wait for this
}
