import express from 'express';
import { pool } from './db.js';
import { checkHealth } from './health.js';
import { redis } from './redis.js';

const app = express();
app.disable('x-powered-by');

app.get('/health', async (_req, res) => {
  const health = await checkHealth({
    postgres: () => pool.query('SELECT 1'),
    redis: () => redis.ping(),
  });
  res.status(health.status === 'ok' ? 200 : 503).json(health);
});

export default app;
