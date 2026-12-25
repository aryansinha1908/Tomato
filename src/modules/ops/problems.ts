import { alertOps } from '../../infra/alert.js';
import { pool } from '../../infra/postgres.js';

/** Everything that needs a person. An admin sees the open ones in GET /api/ops/problems. */
export const PROBLEM_KINDS = [
  'PAYMENT_FAILED', // the provider says so
  'PAYMENT_REFUSED', // signed and real, but we couldn't use it: a wrong amount, or an order we don't know
  'EXTRA_PAYMENT', // paid twice, so one has to go back
  'NO_RIDER_AVAILABLE', // ready for 15 minutes, and still nobody
  'ORDER_STUCK', // half an hour over its promise
  'RIDER_NOT_THERE', // "picked up" or "delivered", but far away or without a signal
  'CUSTOMER_REPORT', // the customer says something is wrong
  'SLOTS_REPAIRED', // a rider's counter was wrong. Shouldn't ever happen
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

type Details = { subject: string; orderId?: string | null; data?: object | undefined; reopen?: boolean };

/**
 * Puts something on the list, once per kind and subject, and alerts someone if it is new.
 * It uses its own connection on purpose: a refused payment is undone, but the note about it must stay.
 */
export async function reportProblem(kind: ProblemKind, { subject, orderId = null, data = {}, reopen = false }: Details): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO problems (kind, subject, order_id, data)
     VALUES ($1, $2, (SELECT id FROM orders WHERE id = $3), $4)
     ON CONFLICT (kind, subject) DO UPDATE
       SET data = EXCLUDED.data, created_at = now(), resolved_at = NULL, resolved_by = NULL, note = NULL
       WHERE $5 RETURNING id`,
    [kind, subject, orderId, data, reopen],
  );
  if (rows[0]) alertOps(`${kind}: ${subject} (problem ${rows[0].id})`);
}
