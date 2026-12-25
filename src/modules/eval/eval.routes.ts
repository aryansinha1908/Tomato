import { Router } from 'express';
import { limitActors } from '../../api/middleware/rate-limit.js';
import { validate } from '../../shared/validation.js';
import { actorsBody } from './eval.schema.js';
import { createActors } from './eval.service.js';

// Hands out tokens without a login, so the app only mounts it when EVAL_HOOKS_ENABLED=true.
export const evalRoutes = Router();

evalRoutes.post('/api/eval/actors', limitActors, async (req, res) => {
  res.status(201).json(await createActors(validate(actorsBody, req.body)));
});
