import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { sign } from '../src/modules/payments/signature.js';

// Plays the payment provider: signs a "payment.succeeded" event and sends it to the API.
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    event: { type: 'string', default: `evt_${randomUUID()}` },
    url: { type: 'string', default: `http://localhost:${process.env.PORT || 3000}` },
  },
});
const [orderId, amount] = positionals;
const secret = process.env.WEBHOOK_SECRET;

if (!orderId || !amount || !secret) {
  console.error('Usage: npm run pay -- <order id> <amount> [--event <event id>] [--url <API URL>]');
  if (!secret) console.error('WEBHOOK_SECRET is not set. Add it to .env');
  process.exit(1);
}

const body = Buffer.from(
  JSON.stringify({ id: values.event, type: 'payment.succeeded', data: { order_id: orderId, amount: Number(amount) } }),
);
try {
  const res = await fetch(`${values.url}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sign(secret, body) },
    body,
  });
  console.log(`${values.event}: ${res.status} ${await res.text()}`);
  if (!res.ok) process.exitCode = 1;
} catch {
  console.error(`Could not reach ${values.url}. Is the API running? (npm run dev)`);
  process.exitCode = 1;
}
