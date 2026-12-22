import { Router } from 'express';
import { currentUser, requireAuth } from '../../api/middleware/auth.js';
import { limitGuesses, limitSignIns } from '../../api/middleware/rate-limit.js';
import { validate } from '../../shared/validation.js';
import { loginBody, registerBody } from './auth.schema.js';
import { getUser, login, register } from './auth.service.js';

export const authRoutes = Router();

authRoutes.post('/api/auth/register', limitSignIns, async (req, res) => {
  res.status(201).json(await register(validate(registerBody, req.body)));
});

authRoutes.post('/api/auth/login', limitSignIns, limitGuesses, async (req, res) => {
  const { email, password } = validate(loginBody, req.body);
  res.json(await login(email, password));
});

authRoutes.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ user: await getUser(currentUser(req).id) });
});
