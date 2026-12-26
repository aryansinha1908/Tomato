import { z } from 'zod';
import { id } from '../../shared/validation.js';
import { role, user, userStatus } from '../auth/auth.schema.js';
import { PROBLEM_KINDS } from './problems.js';

const page = { limit: z.coerce.number().int().min(1).max(100).default(50) };
const time = z.iso.datetime();

export const problemParams = z.object({ id: z.string().regex(/^\d{1,18}$/) }); // a bigint, so not a JS number
export const problemQuery = z.object({
  open: z.stringbool().default(true).meta({ description: 'false: those already resolved' }),
  kind: z.enum(PROBLEM_KINDS).optional(),
  before: problemParams.shape.id.optional().meta({ description: 'The `next` of the page before' }),
  ...page,
});
export const resolveBody = z.object({
  note: z.string().trim().max(500).optional().meta({ description: 'For other admins' }),
  reply: z.string().trim().max(500).optional().meta({ description: 'For the customer who reported it' }),
});
export const problem = z.object({
  id: z.string(),
  kind: z.enum(PROBLEM_KINDS),
  subject: z.string().meta({ description: 'The order, payment event or rider it is about' }),
  order_id: id.nullable(),
  data: z.record(z.string(), z.unknown()),
  created_at: time,
  resolved_at: time.nullable(),
  resolved_by: id.nullable(),
  note: z.string().nullable(),
  reply: z.string().nullable(),
});
export const problemPage = z.object({ problems: z.array(problem), next: z.string().nullable() });

export const userQuery = z.object({
  status: userStatus.optional().meta({ description: 'pending: waiting for approval' }),
  role: role.optional(),
  q: z.string().trim().max(100).optional().meta({ description: 'Part of the name or email' }),
  after: id.optional().meta({ description: 'The `next` of the page before' }),
  ...page,
});
export const userStatusBody = z.object({ status: userStatus.exclude(['pending']) });
export const userPage = z.object({ users: z.array(user.extend({ created_at: time })), next: id.nullable() });

export const accountHistory = z.object({
  events: z.array(z.object({
    type: z.string().meta({ description: 'STATUS_CHANGED: approved, blocked or let in again. RESTAURANT_CHANGED: a new name or address' }),
    data: z.record(z.string(), z.unknown()),
    actor_id: id,
    created_at: time,
  })),
});

const refundId = z.string().trim().min(1).max(200);
export const refundParams = z.object({ id, refundId });
export const refundBody = z.object({
  refund_id: refundId.meta({ description: "The payment provider's id for this refund. Sending it twice changes nothing" }),
  amount: z.number().int().min(1).max(2_147_483_647),
  goodwill: z.boolean().default(false).meta({ description: 'true: this is more than we owe, on purpose, such as for cold food' }),
});
export const historyQuery = z.object({
  before: problemParams.shape.id.optional().meta({ description: 'The `next` of the answer before' }),
});
export const history = z.object({
  events: z.array(z.object({
    id: z.string(),
    type: z.string(),
    data: z.record(z.string(), z.unknown()),
    actor_id: id.nullable().meta({ description: 'null: the system' }),
    created_at: time,
  })),
  next: z.string().nullable().meta({ description: 'There are older entries: send this as `before`. null: this is all' }),
});

const seconds = z.number().int().nullable();
export const stats = z.object({
  hours: z.number().int(),
  placed: z.number().int(),
  delivered: z.number().int(),
  delivered_late: z.number().int().meta({ description: 'More than 2 minutes after the promise' }),
  cancelled: z.number().int(),
  payments_failed: z.number().int(),
  offers_ignored: z.number().int(),
  find_rider_seconds: z.object({ typical: seconds, slowest_5_percent: seconds }).meta({ description: 'From "ready" to a rider who accepted' }),
  delivery_seconds: z.object({ typical: seconds, slowest_5_percent: seconds }).meta({ description: 'From "paid" to "delivered"' }),
  open_problems: z.number().int(),
  waiting_for_approval: z.number().int(),
  waiting_for_rider_now: z.number().int(),
});
