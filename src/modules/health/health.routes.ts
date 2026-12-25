import { Router } from 'express';
import { pool } from '../../infra/postgres.js';
import { redis } from '../../infra/redis.js';
import { someoneSweeps } from '../dispatch/sweep.turns.js';
import { checkHealth } from './health.service.js';

export const healthRoutes = Router();

/** Food has waited over a minute without an offer. (Over 15 minutes is known: it is on the list of problems.) */
async function foodIsWaiting(): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND o.ready_at BETWEEN now() - interval '15 minutes' AND now() - interval '1 minute'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') LIMIT 1`,
  );
  return rowCount === 1;
}

// Anyone can call this, as often as they like. So the answer is kept for a few seconds.
const KEEP_MS = 3_000;
let last: { at: number; health: ReturnType<typeof checkHealth> } | undefined;

healthRoutes.get('/health', async (_req, res) => {
  if (!last || Date.now() - last.at > KEEP_MS) {
    const health = checkHealth({
      postgres: () => pool.query('SELECT 1'),
      redis: () => redis.ping(),
      dispatchStalled: async () => (await foodIsWaiting()) && !(await someoneSweeps()),
    });
    last = { at: Date.now(), health };
  }
  const health = await last.health;
  res.status(health.status === 'ok' ? 200 : 503).json(health);
});
