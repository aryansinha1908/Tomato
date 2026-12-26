import type { z } from 'zod';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { forgetAccess, isShared, refuseShared } from '../auth/access.js';
import type { AuthUser } from '../auth/token.js';
import type { User } from '../auth/auth.schema.js';
import { enqueueDispatch } from '../dispatch/dispatch.queue.js';
import { stopWork } from '../dispatch/offer.service.js';
import { addAccountEvent } from '../auth/auth.service.js';
import { addEvent, lockOrder, type OrderRow, settle, viewOrder } from '../orders/order.queries.js';
import { changeStatus, removeRider } from '../orders/order.service.js';
import type { problemQuery, refundBody, resolveBody, userQuery, userStatusBody } from './ops.schema.js';
import { reportProblem } from './problems.js';

/** Reads one row more than asked for, to know whether there is a next page. */
function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  return { page, next: rows.length > limit ? page.at(-1)!.id : null };
}

const PROBLEM = 'id, kind, subject, order_id, data, created_at, resolved_at, resolved_by, note, reply';

export async function listProblems({ open, kind, before, limit }: z.output<typeof problemQuery>) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT ${PROBLEM} FROM problems
      WHERE (resolved_at IS NULL) = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC LIMIT $4`,
    [open, kind ?? null, before ?? null, limit + 1],
  );
  const { page, next } = pageOf(rows, limit);
  return { problems: page, next };
}

export async function resolveProblem(admin: AuthUser, id: string, { note, reply }: z.output<typeof resolveBody>) {
  const { rows } = await pool.query(
    `UPDATE problems SET resolved_at = coalesce(resolved_at, now()), resolved_by = coalesce(resolved_by, $2),
            note = coalesce($3, note), reply = coalesce($4, reply) WHERE id = $1
     RETURNING ${PROBLEM}`,
    [id, admin.id, note || null, reply || null],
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
  const isPending = await pool.query("SELECT 1 FROM users WHERE id = $1 AND status = 'pending'", [userId]);
  if (status === 'blocked' || !isPending.rowCount) await refuseShared(admin.id);

  const user = await tx(async (db) => {
    const { rows: before } = await db.query<{ status: string }>('SELECT status FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!before[0]) throw new ApiError(404, 'USER_NOT_FOUND', 'No user has this id');
    const { rows } = await db.query<User & { created_at: Date }>(
      'UPDATE users SET status = $2 WHERE id = $1 RETURNING id, role, name, email, status, created_at',
      [userId, status],
    );
    await db.query('UPDATE riders SET paused_until = NULL WHERE id = $1', [userId]);
    await addAccountEvent(db, userId, 'STATUS_CHANGED', { from: before[0].status, to: status }, admin.id);
    return rows[0]!;
  });
  forgetAccess(userId);
  if (status === 'blocked') await takeOverOrders(admin, user);
  return user;
}

/** A blocked account can't go on with its orders, so somebody else has to. One that fails doesn't stop the rest. */
async function takeOverOrders(admin: AuthUser, { id, role }: User): Promise<void> {
  const reason = 'The account was blocked';
  if (role === 'rider') {
    for (const orderId of await stopWork(id)) await enqueueDispatch(orderId).catch(() => {}); // the sweep finds them too
  }
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders WHERE (rider_id = $1 AND status IN ('READY', 'PICKED_UP'))
        OR (restaurant_id = $1 AND status IN ('PLACED', 'ACCEPTED')) OR (customer_id = $1 AND status = 'PLACED')`,
    [id],
  );
  for (const order of rows) {
    const done =
      role !== 'rider'
        ? changeStatus(admin, order.id, { status: 'CANCELLED', reason })
        : order.status === 'READY'
          ? removeRider(admin, order.id, { reason, food_is_back: true })
          // They have the food. Only a person can find out whether it still arrives.
          : reportProblem('LEFT_BEHIND', { subject: order.id, orderId: order.id, data: { rider_id: id }, again: true });
    await done.catch((err: Error) => console.error(`Order ${order.id} of a blocked account:`, err.message));
  }
}

/** Who approved or blocked this account, and what a restaurant changed about itself. The newest first. */
export async function accountHistory(userId: string) {
  const { rows } = await pool.query('SELECT type, data, actor_id, created_at FROM account_events WHERE user_id = $1 ORDER BY id DESC LIMIT 200', [userId]);
  return rows;
}

const HISTORY_PAGE = 500;

/** What happened to an order, and who did it: the newest 500 entries in the order they happened, or those `before`. */
export async function orderHistory(orderId: string, before?: string) {
  const { rows } = await pool.query<{ id: string | null }>(
    `SELECT e.id, e.type, e.data, e.actor_id, e.created_at
       FROM orders o LEFT JOIN order_events e ON e.order_id = o.id AND ($2::bigint IS NULL OR e.id < $2)
      WHERE o.id = $1 ORDER BY e.id DESC LIMIT ${HISTORY_PAGE + 1}`,
    [orderId, before ?? null],
  );
  if (!rows.length) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
  const events = rows.slice(0, HISTORY_PAGE).filter((e) => e.id !== null).reverse();
  return { events, next: rows.length > HISTORY_PAGE ? events[0]!.id : null };
}

// ---------- refunds ----------

/**
 * Writes down a refund that an admin made at the payment provider. This API can't move money itself. It
 * makes sure that nobody pays the same refund twice, or more than we owe without meaning to.
 */
export async function recordRefund(admin: AuthUser, orderId: string, { refund_id, amount, goodwill }: z.output<typeof refundBody>) {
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
    if (amount > locked.refund_owed && !goodwill) {
      throw new ApiError(422, 'REFUND_NOT_OWED', `We owe ${locked.refund_owed} for this order. Is it the right one? To give more back on purpose, send goodwill: true`);
    }
    await db.query('UPDATE orders SET refunded = refunded + $2 WHERE id = $1', [orderId, amount]);
    await addEvent(db, orderId, 'REFUNDED', { refund_id, amount, ...(goodwill && { goodwill }) }, admin.id);
    return settle(db, orderId);
  });
  return viewOrder(pool, order, admin);
}

/** Takes back a refund that was written down for the wrong order. Its id can then be used for the right one. */
export async function removeRefund(admin: AuthUser, orderId: string, refundId: string) {
  const order = await tx(async (db) => {
    if (!(await lockOrder(db, orderId))) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const { rows } = await db.query<{ amount: number }>('DELETE FROM refunds WHERE id = $1 AND order_id = $2 RETURNING amount', [refundId, orderId]);
    if (!rows[0]) throw new ApiError(404, 'REFUND_NOT_FOUND', 'This order has no refund with this id');
    await db.query('UPDATE orders SET refunded = refunded - $2 WHERE id = $1', [orderId, rows[0].amount]);
    await addEvent(db, orderId, 'REFUND_REMOVED', { refund_id: refundId, amount: rows[0].amount }, admin.id);
    return settle(db, orderId);
  });
  return viewOrder(pool, order, admin);
}

// ---------- numbers ----------

/** How the last 24 hours went. "Typical" is the median: half were faster, half were slower. */
export async function stats() {
  const typical = (from: string, to: string) =>
    [0.5, 0.95].map((part) => `percentile_cont(${part}) WITHIN GROUP (ORDER BY extract(epoch FROM ${to} - ${from}))::int`);
  const [find, findSlow] = typical('ready_at', 'assigned_at');
  const [bring, bringSlow] = typical('accepted_at', 'delivered_at');
  const { rows } = await pool.query(
    `WITH recent AS (SELECT * FROM orders WHERE placed_at > now() - interval '24 hours')
     SELECT 24 AS hours, count(*)::int AS placed,
            count(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
            count(*) FILTER (WHERE status = 'DELIVERED' AND delivered_at > promised_at + interval '2 minutes')::int AS delivered_late,
            count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
            (SELECT count(*)::int FROM order_events e JOIN recent r ON r.id = e.order_id WHERE e.type = 'PAYMENT_FAILED') AS payments_failed,
            (SELECT count(*)::int FROM offers f JOIN recent r ON r.id = f.order_id WHERE f.status = 'EXPIRED') AS offers_ignored,
            json_build_object('typical', ${find}, 'slowest_5_percent', ${findSlow}) AS find_rider_seconds,
            json_build_object('typical', ${bring}, 'slowest_5_percent', ${bringSlow}) AS delivery_seconds,
            (SELECT count(*)::int FROM problems WHERE resolved_at IS NULL) AS open_problems,
            (SELECT count(*)::int FROM users WHERE status = 'pending') AS waiting_for_approval,
            (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting_for_rider_now
       FROM recent`,
  );
  return rows[0];
}
