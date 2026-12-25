import type { z } from 'zod';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { forgetAccess, isShared, refuseShared } from '../auth/access.js';
import type { AuthUser } from '../auth/token.js';
import { addEvent, lockOrder, type OrderRow, viewOrder } from '../orders/order.queries.js';
import type { problemQuery, refundBody, userQuery, userStatusBody } from './ops.schema.js';

/** Reads one row more than asked for, to know whether there is a next page. */
function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  return { page, next: rows.length > limit ? page.at(-1)!.id : null };
}

export async function listProblems({ open, kind, before, limit }: z.output<typeof problemQuery>) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id, kind, subject, order_id, data, created_at, resolved_at, resolved_by, note FROM problems
      WHERE (resolved_at IS NULL) = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC LIMIT $4`,
    [open, kind ?? null, before ?? null, limit + 1],
  );
  const { page, next } = pageOf(rows, limit);
  return { problems: page, next };
}

export async function resolveProblem(admin: AuthUser, id: string, note?: string) {
  const { rows } = await pool.query(
    `UPDATE problems SET resolved_at = coalesce(resolved_at, now()), resolved_by = coalesce(resolved_by, $2),
            note = coalesce($3, note) WHERE id = $1
     RETURNING id, kind, subject, order_id, data, created_at, resolved_at, resolved_by, note`,
    [id, admin.id, note || null],
  );
  if (!rows[0]) throw new ApiError(404, 'PROBLEM_NOT_FOUND', 'No problem has this id');
  return rows[0];
}

export async function listUsers(admin: AuthUser, { status, role, q, after, limit }: z.output<typeof userQuery>) {
  // Everyone can log in as the demo admin, so that one doesn't see or search emails.
  const email = (await isShared(admin.id)) ? 'NULL::text' : 'email';
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id, role, name, ${email} AS email, status, created_at FROM users
      WHERE ($1::text IS NULL OR status = $1) AND ($2::user_role IS NULL OR role = $2)
        AND ($3::text IS NULL OR strpos(lower(name || ' ' || coalesce(${email}, '')), lower($3)) > 0)
        AND ($4::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM users WHERE id = $4))
      ORDER BY created_at DESC, id DESC LIMIT $5`,
    [status ?? null, role ?? null, q || null, after ?? null, limit + 1],
  );
  const { page, next } = pageOf(rows, limit);
  return { users: page, next };
}

/** Approves a new rider or restaurant, blocks an account, or lets it in again. */
export async function setUserStatus(admin: AuthUser, userId: string, { status }: z.output<typeof userStatusBody>) {
  if (userId === admin.id) throw new ApiError(409, 'OWN_ACCOUNT', "You can't change your own status");
  // The public demo admin may approve accounts, but not block or unblock any. And nobody can block the demo logins.
  if (status === 'blocked') await refuseShared(userId);
  const { rows: now } = await pool.query("SELECT 1 FROM users WHERE id = $1 AND status = 'pending'", [userId]);
  if (status === 'blocked' || !now[0]) await refuseShared(admin.id);
  const { rows } = await pool.query(
    'UPDATE users SET status = $2 WHERE id = $1 RETURNING id, role, name, email, status, created_at',
    [userId, status],
  );
  if (!rows[0]) throw new ApiError(404, 'USER_NOT_FOUND', 'No user has this id');
  forgetAccess(userId);
  console.log(`Admin ${admin.id} set user ${userId} to ${status}`);
  return rows[0];
}

/** Everything that happened to an order, and who did it. */
export async function orderHistory(orderId: string) {
  const { rows } = await pool.query(
    `SELECT e.type, e.data, e.actor_id, e.created_at FROM orders o LEFT JOIN order_events e ON e.order_id = o.id
      WHERE o.id = $1 ORDER BY e.id LIMIT 1000`,
    [orderId],
  );
  if (!rows.length) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return rows;
}

/**
 * Writes down a refund that an admin made at the payment provider. This API can't move money itself. It
 * makes sure that nobody pays the same refund twice, or more than the customer paid.
 */
export async function recordRefund(admin: AuthUser, orderId: string, { refund_id, amount }: z.output<typeof refundBody>) {
  const order = await tx(async (db) => {
    const locked = await lockOrder(db, orderId);
    if (!locked) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const added = await db.query(
      'INSERT INTO refunds (id, order_id, amount, admin_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [refund_id, orderId, amount, admin.id],
    );
    if (!added.rowCount) {
      const { rows } = await db.query('SELECT 1 FROM refunds WHERE id = $1 AND order_id = $2 AND amount = $3', [refund_id, orderId, amount]);
      if (rows[0]) return locked; // sent twice: same answer
      throw new ApiError(409, 'REFUND_ID_USED', 'This refund id was already used for something else');
    }
    const { rows: paid } = await db.query<{ total: number }>(
      'SELECT coalesce(sum(amount), 0)::float AS total FROM payment_events WHERE order_id = $1',
      [orderId],
    );
    const left = paid[0]!.total - locked.refunded;
    if (amount > left) throw new ApiError(422, 'REFUND_TOO_HIGH', `At most ${left} can still be paid back for this order`);
    const { rows } = await db.query<OrderRow>(
      'UPDATE orders SET refunded = refunded + $2, refund_owed = greatest(0, refund_owed - $2) WHERE id = $1 RETURNING *',
      [orderId, amount],
    );
    await addEvent(db, orderId, 'REFUNDED', { refund_id, amount }, admin.id);
    return rows[0]!;
  });
  return viewOrder(pool, order, admin);
}
