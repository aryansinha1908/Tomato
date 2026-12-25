import { z } from 'zod';
import { id } from '../../shared/validation.js';

// Every event has these. We read them first, so event types we don't handle can be ignored.
export const anyEvent = z.object({ id: z.string().min(1).max(255), type: z.string().min(1) });

export const paymentSucceeded = z.object({
  id: anyEvent.shape.id,
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: id, amount: z.number().int().min(0).max(2_147_483_647) }), // what a Postgres int holds
});
export type PaymentSucceeded = z.output<typeof paymentSucceeded>;

export const paymentFailed = z.object({ data: z.object({ order_id: id }) });

export const webhookResult = z.enum(['accepted', 'duplicate', 'already_paid', 'refund_due', 'failed', 'ignored']);
export type WebhookResult = z.infer<typeof webhookResult>;
export const webhookReply = z.object({ received: z.literal(true), result: webhookResult });
