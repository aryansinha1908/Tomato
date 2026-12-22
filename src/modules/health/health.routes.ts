import { Router } from 'express';
import { pool } from '../../infra/postgres.js';
import { redis } from '../../infra/redis.js';
import { checkHealth } from './health.service.js';

export const healthRoutes = Router();

healthRoutes.get('/health', async (_req, res) => {
  const health = await checkHealth({
    postgres: () => pool.query('SELECT 1'),
    redis: () => redis.ping(),
  });
  res.status(health.status === 'ok' ? 200 : 503).json(health);
});
