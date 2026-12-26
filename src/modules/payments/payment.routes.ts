import express, { Router } from 'express';
import { limitWebhook } from '../../api/middleware/rate-limit.js';
import { config } from '../../config/index.js';
import { ApiError } from '../../shared/errors.js';
import { repairText } from '../../shared/text.js';
import { validate } from '../../shared/validation.js';
import { reportProblem } from '../ops/problems.js';
import { anyEvent, anyPayment, paymentSucceeded, type WebhookResult } from './payment.schema.js';
import { recordFailure, recordPayment } from './payment.service.js';
import { verifySignature } from './signature.js';

// The app mounts this before express.json(). The signature covers the exact bytes that were
// sent, and parsing JSON then writing it out again can change them.
export const paymentRoutes = Router();

const rawBody = express.raw({ type: () => true });

paymentRoutes.post('/api/payments/webhook', limitWebhook, rawBody, async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0); // no body leaves it undefined
  verifySignature(config.WEBHOOK_SECRET, req.get('x-signature'), raw);

  // Trust nothing in the body until here.
  const event = parseJson(raw);
  const { id, type } = validate(anyEvent, event);
  res.json({ received: true, result: await handle(id, type, event) });
});

// Money that moves in a way this app can't follow, such as a dispute, or a type with a typo.
const ABOUT_MONEY = /refund|dispute|chargeback|revers|succ|fail/i;

async function handle(eventId: string, type: string, event: unknown): Promise<WebhookResult> {
  // Anyone who knows the secret writes these, and in test mode that is everyone. So keep a few short facts only.
  const { order_id, amount, reason } = anyPayment.safeParse(event).data?.data ?? {};
  const facts = { event: eventId, type: type.slice(0, 100), order: order_id, amount, reason: reason?.slice(0, 200) };

  if (type === 'payment.failed') {
    if (order_id) await recordFailure(order_id, facts);
    return 'failed';
  }
  if (type === 'payment.succeeded') {
    try {
      return await recordPayment(validate(paymentSucceeded, event));
    } catch (err) {
      // The provider really has this money, and we refuse the event. Someone must find out why.
      if (err instanceof ApiError) {
        await reportProblem('PAYMENT_REFUSED', { subject: `${eventId} ${order_id ?? ''}`.trim(), orderId: order_id ?? null, data: { why: err.message, ...facts } });
      }
      throw err;
    }
  }
  // Providers retry until they get a 2xx, so also say yes to events we don't need.
  if (!ABOUT_MONEY.test(type)) return 'ignored';
  await reportProblem('PAYMENT_UNHANDLED', { subject: eventId, orderId: order_id ?? null, data: facts });
  return 'reported';
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'), repairText);
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'The body is not valid JSON');
  }
}
