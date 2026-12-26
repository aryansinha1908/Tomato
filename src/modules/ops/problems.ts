import type pg from 'pg';
import { alertOps } from '../../infra/alert.js';
import { pool } from '../../infra/postgres.js';

/** Everything that needs a person. An admin sees the open ones in GET /api/ops/problems. */
export const PROBLEM_KINDS = [
  'PAYMENT_FAILED', // older entries. A failed payment is now part of the order's history
  'PAYMENT_REFUSED', // signed and real, but we couldn't use it: a wrong amount, or an order we don't know
  'PAYMENT_UNHANDLED', // about money, but this app can't act on it, such as a dispute
  'EXTRA_PAYMENT', // paid twice
  'REFUND_DUE', // money has to go back. Closes itself once it is written down
  'NO_RIDER_AVAILABLE', // ready for 15 minutes, and still nobody
  'ORDER_STUCK', // half an hour over its promise
  'LEFT_BEHIND', // its rider was blocked while carrying the food
  'RIDER_NOT_THERE', // "picked up" or "delivered", but far away or without a signal
  'RIDER_GIVES_BACK', // took and gave back 5 orders in a day, so gets no more for a day
  'RESTAURANT_CHANGED', // a new name or address, so it has to be approved again
  'CUSTOMER_REPORT', // the customer says something is wrong
  'SLOTS_REPAIRED', // a rider's counter was wrong. Shouldn't ever happen
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

type Details = {
  subject: string;
  orderId?: string | null;
  data?: object | undefined;
  again?: boolean; // it can happen again after someone closed it
  quiet?: boolean; // on the list, but nobody is alarmed
};

/**
 * Puts something on the list and alerts someone. While it is open, the same thing isn't added twice and alarms
 * nobody again. With its own connection, the note stays even if the transaction it is about is undone.
 */
export async function reportProblem(
  kind: ProblemKind,
  { subject, orderId = null, data = {}, again = false, quiet = false }: Details,
  db: pg.ClientBase | pg.Pool = pool,
): Promise<void> {
  // The closed entry keeps its text and its note. Only its name changes, to make room for the new one.
  if (again) {
    await db.query("UPDATE problems SET subject = subject || ' #' || id WHERE kind = $1 AND subject = $2 AND resolved_at IS NOT NULL", [kind, subject]);
  }
  const { rows } = await db.query<{ id: string; is_new: boolean }>(
    `INSERT INTO problems (kind, subject, order_id, data)
     VALUES ($1, $2, (SELECT id FROM orders WHERE id = $3), $4)
     ON CONFLICT (kind, subject) DO UPDATE SET data = EXCLUDED.data WHERE $5
     RETURNING id, xmax = 0 AS is_new`, // xmax is 0 for a row that was just inserted
    [kind, subject, orderId, data, again],
  );
  if (rows[0]?.is_new && !quiet) alertOps(`${kind}: ${subject} (problem ${rows[0].id})`);
}

/** It has been dealt with, without anyone clicking on it. */
export async function closeProblem(kind: ProblemKind, subject: string, db: pg.ClientBase | pg.Pool = pool): Promise<void> {
  await db.query('UPDATE problems SET resolved_at = now() WHERE kind = $1 AND subject = $2 AND resolved_at IS NULL', [kind, subject]);
}
