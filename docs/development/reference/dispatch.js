// Reference dispatch core: Postgres decides, Redis suggests, BullMQ schedules.
//
// Lock order in every transaction: order -> offer -> rider.
// Each transaction touches one order and one rider, so they cannot deadlock.

const OFFER_TTL_MS = Number(process.env.OFFER_TTL_MS ?? 30_000);
const EXPIRY_GRACE_MS = 250; // the job must never fire before the database agrees time is up
const ONLINE_MS = 60_000;
const GIVE_UP_MIN = 15; // after this, stop retrying and leave the order for ops
// Search wider the longer the food has been waiting.
const radiusKm = (waitedS) => (waitedS < 10 ? 3 : waitedS < 20 ? 5 : 8);

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createDispatch({ pool, redis, queue }) {
  async function tx(fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  const event = (c, orderId, type, data, actor = null) =>
    c.query('INSERT INTO order_events (order_id, type, data, actor_id) VALUES ($1,$2,$3,$4)', [orderId, type, data, actor]);
  const lockOrder = async (c, id) =>
    (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
  const releaseSlot = (c, riderId) =>
    c.query('UPDATE riders SET slots_used = slots_used - 1 WHERE id = $1', [riderId]);

  // Call after the READY transaction commits. Duplicate dispatch jobs are harmless.
  const enqueue = (orderId) =>
    queue.add('dispatch', { orderId }, { removeOnComplete: true, removeOnFail: 1000 });

  // ---------- location store ----------
  async function ping(riderId, lat, lng) {
    const now = Date.now();
    await redis.multi()
      .geoadd('riders:geo', lng, lat, riderId) // Redis wants lng first
      .zadd('riders:seen', now, riderId)
      .publish(`rider:${riderId}`, JSON.stringify({ lat, lng, at: now }))
      .exec();
  }

  async function nearby(lat, lng, km) {
    const hits = await redis.call('GEOSEARCH', 'riders:geo', 'FROMLONLAT', lng, lat,
      'BYRADIUS', km, 'km', 'ASC', 'COUNT', 200, 'WITHDIST');
    if (!hits.length) return [];
    const seen = await redis.zmscore('riders:seen', hits.map((h) => h[0]));
    const cutoff = Date.now() - ONLINE_MS;
    return hits
      .filter((_, i) => seen[i] !== null && Number(seen[i]) > cutoff)
      .map(([id, dist]) => ({ id, distance: Math.round(Number(dist) * 1000) }));
  }

  // ---------- worker: job "dispatch" ----------
  async function dispatch({ orderId }) {
    const { rows: [o] } = await pool.query(
      `SELECT r.lat, r.lng, extract(epoch FROM now() - o.ready_at)::float AS waited
         FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
        WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`, [orderId]);
    if (!o) return 'done';

    const near = await nearby(o.lat, o.lng, radiusKm(o.waited));
    // Riders with a free slot; those not yet asked about this order first, then nearest.
    const { rows: candidates } = await pool.query(
      `SELECT r.id, c.distance
         FROM unnest($2::uuid[], $3::int[]) AS c(id, distance)
         JOIN riders r ON r.id = c.id AND r.slots_used < r.capacity
         LEFT JOIN LATERAL (SELECT count(*) AS n FROM offers f
                             WHERE f.order_id = $1 AND f.rider_id = r.id) asked ON true
        ORDER BY asked.n, c.distance`,
      [orderId, near.map((r) => r.id), near.map((r) => r.distance)]);

    for (const rider of candidates) {
      const result = await offer(orderId, rider);
      if (result !== 'rider_full') return result;
    }
    return 'no_rider'; // nobody free: sweep() retries every second, with a wider radius
  }

  async function offer(orderId, rider) {
    let made;
    try {
      made = await tx(async (c) => {
        const o = await lockOrder(c, orderId);
        if (o.status !== 'READY' || o.rider_id) return 'done';
        const { rows: [f] } = await c.query(
          `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
           VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 ms')
           ON CONFLICT DO NOTHING RETURNING id`, // offers_one_pending: another worker already offered
          [orderId, rider.id, rider.distance, OFFER_TTL_MS]);
        if (!f) return 'done';
        const { rowCount } = await c.query(
          'UPDATE riders SET slots_used = slots_used + 1 WHERE id = $1 AND slots_used < capacity', [rider.id]);
        if (!rowCount) throw new ApiError(409, 'RIDER_FULL', 'Rider has no free slot'); // undo the offer
        await event(c, orderId, 'OFFER_SENT', { rider_id: rider.id, offer_id: f.id });
        return { offerId: f.id };
      });
    } catch (e) {
      if (e.code === 'RIDER_FULL') return 'rider_full';
      throw e;
    }
    if (made.offerId) {
      await queue.add('expire', made, { delay: OFFER_TTL_MS + EXPIRY_GRACE_MS, removeOnComplete: true });
      return 'offered';
    }
    return made;
  }

  // ---------- worker: job "expire" ----------
  async function expire({ offerId }) {
    const orderId = await tx(async (c) => {
      const { rows: [ref] } = await c.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
      if (!ref) return null;
      await lockOrder(c, ref.order_id);
      const { rows: [f] } = await c.query(
        `UPDATE offers SET status = 'EXPIRED'
          WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING *`, [offerId]);
      if (!f) return null; // accepted, cancelled, or not due yet
      await releaseSlot(c, f.rider_id);
      await event(c, f.order_id, 'OFFER_EXPIRED', { rider_id: f.rider_id });
      return f.order_id;
    });
    if (orderId) await enqueue(orderId);
    return !!orderId;
  }

  // ---------- POST /api/riders/:id/offers/:offerId/accept ----------
  async function accept(riderId, offerId) {
    const order = await tx(async (c) => {
      const { rows: [ref] } = await c.query(
        'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
      if (!ref) throw new ApiError(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');
      const o = await lockOrder(c, ref.order_id);
      const { rowCount } = await c.query(
        `UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
          WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`, [offerId]);
      if (!rowCount) {
        const { rows: [f] } = await c.query('SELECT status FROM offers WHERE id = $1', [offerId]);
        if (f.status === 'ACCEPTED') return o; // the rider's app retried: same answer
        throw new ApiError(409, 'OFFER_EXPIRED', 'This offer is no longer available');
      }
      const { rows: [won] } = await c.query(
        `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp()
          WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`, [ref.order_id, riderId]);
      if (!won) throw new ApiError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');
      await event(c, won.id, 'RIDER_ASSIGNED', { rider_id: riderId }, riderId);
      return won; // the slot was reserved when the offer was made
    });
    await redis.publish(`order:${order.id}`, JSON.stringify({ type: 'assigned', rider_id: riderId }));
    return order;
  }

  // ---------- repeatable job, every second ----------
  // Retries orders with no free rider, and repairs anything lost if Redis or a worker died.
  async function sweep() {
    const { rows: due } = await pool.query(
      `SELECT id FROM offers WHERE status = 'PENDING'
          AND expires_at < clock_timestamp() - interval '1 second' LIMIT 200`);
    for (const f of due) await expire({ offerId: f.id });
    const { rows: waiting } = await pool.query(
      `SELECT o.id FROM orders o
        WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at < now() - interval '1 second'
          AND o.ready_at > now() - $1 * interval '1 minute'
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        ORDER BY o.ready_at LIMIT 200`, [GIVE_UP_MIN]);
    for (const o of waiting) await dispatch({ orderId: o.id });
    const silent = await redis.zrangebyscore('riders:seen', '-inf', Date.now() - ONLINE_MS);
    if (silent.length) await redis.multi().zrem('riders:geo', ...silent).zrem('riders:seen', ...silent).exec();
  }

  return { tx, lockOrder, releaseSlot, event, enqueue, ping, nearby, dispatch, expire, accept, sweep };
}
