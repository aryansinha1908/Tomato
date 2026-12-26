import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { nearby, type NearbyRider } from '../locations/location.store.js';
import { reportProblem } from '../ops/problems.js';
import { lockOrder } from '../orders/order.queries.js';
import type { OrderStatus } from '../orders/order.schema.js';
import { announceChange, applyTransition } from '../orders/order.service.js';
import { closeOffer, offerToBest, radiusKm, rank, statsOf } from './dispatch.service.js';

// The safety net. It works only from what Postgres says, so it repairs anything lost when Redis
// or a worker died, and it retries orders that found no free rider.

/** Runs every second (see sweep.turns.ts). `thorough`, every 30 seconds, also looks for orders that go nowhere. */
export async function sweep({ thorough }: { thorough: boolean }): Promise<void> {
  await closeOverdueOffers();
  if (thorough) {
    await giveUp();
    await reportStuckOrders();
  }
  await retryWaitingOrders();
}

/** One order that can't be handled mustn't stop the rest. The next sweep tries it again. */
async function each<T extends { id: string }>(rows: T[], handle: (row: T) => Promise<unknown>): Promise<void> {
  for (const row of rows) {
    await handle(row).catch((err: Error) => console.error(`Sweep, ${row.id}:`, err.message));
  }
}

async function closeOverdueOffers() {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM offers
      WHERE status = 'PENDING' AND expires_at < clock_timestamp() - interval '1 second'
      ORDER BY expires_at LIMIT 200`,
  );
  await each(rows, (offer) => closeOffer(offer.id));
}

// ---------- orders that go nowhere ----------

const lostNoRider = (within: string) => `NOT EXISTS (
  SELECT 1 FROM order_events e WHERE e.order_id = orders.id AND e.type = 'RIDER_REMOVED' AND e.created_at > now() - interval '${within}')`;

// Nothing waits forever. Longer than this, nobody still wants the food, and a customer who paid gets a refund.
// `now` is SQL: /health asks the same question about 10 minutes ago.
const GIVE_UP: { status: OrderStatus; after: (now: string) => string; reason: string }[] = [
  { status: 'PLACED', after: (now) => `placed_at < ${now} - interval '60 minutes'`, reason: 'It was not paid within an hour' },
  {
    status: 'ACCEPTED',
    // Some kitchens plan 3 hours for a cake. Those get an hour more than we promised.
    after: (now) => `accepted_at < ${now} - interval '3 hours' AND coalesce(promised_at, accepted_at) < ${now} - interval '1 hour'`,
    reason: 'The restaurant did not finish it',
  },
  {
    status: 'READY',
    // An order whose rider was just taken away gets a new chance first.
    after: (now) => `rider_id IS NULL AND ready_at < ${now} - interval '2 hours' AND ${lostNoRider('2 hours')}`,
    reason: 'We found no rider',
  },
];

async function giveUp() {
  for (const { status, after, reason } of GIVE_UP) {
    const tooLong = (db: pg.ClientBase | pg.Pool, id: string | null) =>
      db.query<{ id: string }>(
        `SELECT id FROM orders WHERE status = $1 AND ${after('now()')} AND ($2::uuid IS NULL OR id = $2) LIMIT 50`,
        [status, id],
      );
    await each((await tooLong(pool, null)).rows, async ({ id }) => {
      const cancelled = await tx(async (db) => {
        const order = await lockOrder(db, id);
        if (!order || !(await tooLong(db, id)).rowCount) return false; // it moved on while we waited for the lock
        await applyTransition(db, order, 'CANCELLED', null, { reason });
        return true;
      });
      if (cancelled) announceChange(id, status, 'CANCELLED', null);
    });
  }
}

/** Puts orders that need a person on the list of problems. */
async function reportStuckOrders() {
  const { rows: noRider } = await pool.query<{ id: string }>(
    `INSERT INTO order_events (order_id, type)
     SELECT id, 'NO_RIDER_AVAILABLE' FROM orders
      WHERE status = 'READY' AND rider_id IS NULL AND ready_at < now() - interval '15 minutes' AND ${lostNoRider('15 minutes')}
        AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = orders.id AND e.type = 'NO_RIDER_AVAILABLE')
      LIMIT 50 RETURNING order_id AS id`,
  );
  await each(noRider, ({ id }) => reportProblem('NO_RIDER_AVAILABLE', { subject: id, orderId: id }));

  // Closing the problem gives the order an hour. If it is still stuck then, the alarm rings again.
  const { rows: stuck } = await pool.query<{ id: string; status: OrderStatus }>(
    `SELECT o.id, o.status FROM orders o
      WHERE o.status IN ('ACCEPTED', 'READY', 'PICKED_UP') AND o.promised_at < now() - interval '30 minutes'
        AND NOT EXISTS (SELECT 1 FROM problems p WHERE p.order_id = o.id AND p.kind = 'ORDER_STUCK'
                           AND (p.resolved_at IS NULL OR p.resolved_at > now() - interval '1 hour'))
      ORDER BY o.promised_at LIMIT 50`,
  );
  await each(stuck, ({ id, status }) => reportProblem('ORDER_STUCK', { subject: id, orderId: id, data: { status }, again: true }));
}

/**
 * Is there an order that somebody has to watch? Every unfinished one, also while a rider carries it. After 12
 * hours it no longer counts: by then it is on the list of problems, and the free database has to sleep some time.
 */
export async function hasOpenOrders(): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM orders WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP') AND placed_at > now() - interval '12 hours' LIMIT 1`,
  );
  return rowCount === 1;
}

/** For /health: food waited a minute without an offer, or an order is still open that the sweep should have ended. */
export async function isWorkLeftUndone(): Promise<boolean> {
  const overdue = GIVE_UP.map(({ status, after }) => `(status = '${status}' AND ${after("(now() - interval '10 minutes')")})`).join(' OR ');
  const { rowCount } = await pool.query(
    `SELECT 1 FROM orders
      WHERE (status = 'READY' AND rider_id IS NULL AND ready_at < now() - interval '1 minute'
             AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = orders.id AND f.status = 'PENDING'))
         OR ${overdue} LIMIT 1`,
  );
  return rowCount === 1;
}

// ---------- orders waiting for a rider ----------

const AT_ONCE = 5; // of our 10 connections, so requests still get through

async function retryWaitingOrders() {
  const { rows: waiting } = await pool.query<{ id: string; lat: number; lng: number; waited: number }>(
    `SELECT o.id, o.pickup_lat AS lat, o.pickup_lng AS lng, extract(epoch FROM now() - o.ready_at)::float AS waited
       FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at < now() - interval '1 second'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT 5000`,
  );
  if (!waiting.length) return;

  // One search in Redis for all of them. Hundreds can wait at the same restaurant, so sort riders once per place.
  const ridersAround = await nearby(waiting, Math.max(...waiting.map((o) => radiusKm(o.waited))));
  const perPlace = new Map<string, NearbyRider[]>();
  const ridersNear = new Map<string, NearbyRider[]>();
  for (const { id, lat, lng, waited } of waiting) {
    const km = radiusKm(waited);
    const place = `${lat},${lng},${km}`;
    if (!perPlace.has(place)) perPlace.set(place, ridersAround({ lat, lng }, km));
    if (perPlace.get(place)!.length) ridersNear.set(id, perPlace.get(place)!);
  }
  if (!ridersNear.size) return;

  // Plan in memory, the longest wait first. Only a plan: sendOffer checks every slot again, with a lock.
  const riderIds = [...new Set([...perPlace.values()].flat().map((r) => r.id))];
  const stats = await statsOf([...ridersNear.keys()], riderIds);
  const plan: { id: string; candidates: NearbyRider[] }[] = [];
  for (const [id, near] of ridersNear) {
    const candidates = rank(id, near, stats);
    if (!candidates[0]) continue;
    plan.push({ id, candidates });
    stats.riders.get(candidates[0].id)!.free -= 1;
  }
  for (let i = 0; i < plan.length; i += AT_ONCE) {
    await Promise.all(plan.slice(i, i + AT_ONCE).map((next) => each([next], ({ id, candidates }) => offerToBest(id, candidates))));
  }
}

// ---------- riders' slots ----------

/**
 * A rider's slots_used should always be their open offers plus their unfinished orders. This compares the
 * two, repairs what is off and reports it, because a slot that is never given back means a rider who gets
 * fewer orders forever.
 */
export async function repairSlots(): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT r.id FROM riders r LEFT JOIN (
       SELECT rider_id, count(*) AS n FROM (
         SELECT rider_id FROM offers WHERE status = 'PENDING'
         UNION ALL
         SELECT rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')) held
        GROUP BY rider_id) h ON h.rider_id = r.id
      WHERE r.slots_used <> coalesce(h.n, 0) LIMIT 50`,
  );
  await each(rows, async ({ id }) => {
    const repaired = await tx(async (db) => {
      await db.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [id]);
      // Counted again now that we have the lock: whoever had it before us may have changed the numbers.
      const { rows: done } = await db.query<{ slots: number }>(
        `WITH held AS (
           SELECT least(r.capacity,
                    (SELECT count(*) FROM offers WHERE rider_id = r.id AND status = 'PENDING') +
                    (SELECT count(*) FROM orders WHERE rider_id = r.id AND status IN ('READY', 'PICKED_UP')))::int AS n
             FROM riders r WHERE r.id = $1)
         UPDATE riders SET slots_used = held.n FROM held WHERE id = $1 AND slots_used <> held.n RETURNING slots_used AS slots`,
        [id],
      );
      return done[0];
    });
    if (repaired) await reportProblem('SLOTS_REPAIRED', { subject: id, data: repaired, again: true });
  });
}
