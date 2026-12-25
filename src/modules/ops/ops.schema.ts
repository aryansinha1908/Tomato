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
export const resolveBody = z.object({ note: z.string().trim().max(500).optional() });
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

export const refundBody = z.object({
  refund_id: z.string().trim().min(1).max(200).meta({ description: "The payment provider's id for this refund. Sending it twice changes nothing" }),
  amount: z.number().int().min(1).max(2_147_483_647),
});
export const history = z.object({
  events: z.array(z.object({
    type: z.string(),
    data: z.record(z.string(), z.unknown()),
    actor_id: id.nullable().meta({ description: 'null: the system' }),
    created_at: time,
  })),
});
