import { z } from 'zod';
import { id, isObject } from '../../shared/validation.js';
import { orderStatus } from '../orders/order.schema.js';
import { DELAY_REASONS } from './delay.js';

export const askBody = z.object({
  question: z.string().trim().min(1).max(500),
  order_id: id.optional().meta({ description: 'Leave it out to ask about your current order' }),
  ai: z.boolean().default(true).meta({
    description: 'Your question goes to Google Gemini as you wrote it, without emails and phone numbers. So leave out names and illnesses, or send false: then nothing goes to Google, and you get a standard answer',
  }),
});
export type AskInput = z.output<typeof askBody>;

/** Accepts the common spellings, as for orders. */
export const normalizeAskBody = (body: unknown): unknown =>
  isObject(body)
    ? { question: body.question ?? body.message ?? body.query ?? body.text, order_id: body.order_id ?? body.orderId ?? undefined, ai: body.ai }
    : body;

const delayReason = z.enum(DELAY_REASONS);
export const supportAnswer = z.object({
  answer: z.string(),
  order_id: id.nullable(),
  status: orderStatus.nullable().meta({ description: 'From the database, never from the AI' }),
  eta_seconds: z.number().int().nullable(),
  delay_reason: delayReason.nullable(),
  source: z.enum(['ai', 'template']).meta({
    description: 'Who chose what to say. Every sentence is written by code, from the database',
  }),
});
export type SupportAnswer = z.infer<typeof supportAnswer>;

export const lateOrder = z.object({
  order_id: id,
  status: orderStatus,
  late_seconds: z.number().int(),
  delay_reason: delayReason,
  explanation: z.string(),
  promised_at: z.iso.datetime(),
});
export const lateOrderList = z.object({
  orders: z.array(lateOrder),
  truncated: z.boolean().meta({ description: 'There were too many to look at all of them' }),
});
