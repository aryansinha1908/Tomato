import { waitUntil } from '@vercel/functions';
import { Router } from 'express';
import { pool } from '../../infra/postgres.js';
import { redis } from '../../infra/redis.js';
import { isWorkLeftUndone } from '../dispatch/sweep.js';
import { someoneSweeps, sweepIfNobodyElse } from '../dispatch/sweep.turns.js';
import { checkHealth } from './health.service.js';

// Anyone can call this, as often as they like. So the answer is kept for a few seconds.
const KEEP_MS = 3_000;

export function healthRoutes({ backupSweep }: { backupSweep: boolean }) {
  const router = Router();
  let last: { at: number; health: ReturnType<typeof checkHealth> } | undefined;

  router.get('/health', async (_req, res) => {
    if (!last || Date.now() - last.at > KEEP_MS) {
      const health = checkHealth({
        postgres: () => pool.query('SELECT 1'),
        redis: () => redis.ping(),
        dispatchStalled: async () => (await isWorkLeftUndone()) && !(await someoneSweeps()),
      });
      last = { at: Date.now(), health };
    }
    const health = await last.health;
    // Vercel calls this once an hour to keep the safety net going. Only after looking: otherwise we would always
    // find that someone sweeps, namely us.
    if (backupSweep) waitUntil(sweepIfNobodyElse());
    res.status(health.status === 'ok' ? 200 : 503).json(health);
  });
  return router;
}
