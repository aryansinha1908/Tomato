import { Router } from 'express';
import { limitActors } from '../../api/middleware/rate-limit.js';
import { validate } from '../../shared/validation.js';
import { actorsBody } from './eval.schema.js';
import { createActors } from './eval.service.js';

// Hands out tokens without a login, so the app only mounts it when EVAL_HOOKS_ENABLED=true.
export const evalRoutes = Router();

evalRoutes.post('/api/eval/actors', async (req, res) => {
  const input = validate(actorsBody, req.body);
  await limitActors(req, res, Math.max(1, input.riders + input.restaurants + input.customers));
  res.status(201).json(await createActors(input));
});
