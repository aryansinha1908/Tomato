import express, { Router } from 'express';
import { config } from '../../config/index.js';
import { ApiError } from '../../shared/errors.js';
import { validate } from '../../shared/validation.js';
import { anyEvent, paymentSucceeded, type WebhookResult } from './payment.schema.js';
import { recordPayment } from './payment.service.js';
import { verifySignature } from './signature.js';

// The app mounts this before express.json(). The signature covers the exact bytes that were
// sent, and parsing JSON then writing it out again can change them.
export const paymentRoutes = Router();

const rawBody = express.raw({ type: () => true });

paymentRoutes.post('/api/payments/webhook', rawBody, async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0); // no body leaves it undefined
  verifySignature(config.WEBHOOK_SECRET, req.get('x-signature'), raw);

  // Trust nothing in the body until here.
  const event = parseJson(raw);
  const { type } = validate(anyEvent, event);
  // Providers retry until they get a 2xx, so also say yes to events we don't need.
  const result: WebhookResult =
    type === 'payment.succeeded' ? await recordPayment(validate(paymentSucceeded, event)) : 'ignored';
  res.json({ received: true, result });
});

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'The body is not valid JSON');
  }
}
