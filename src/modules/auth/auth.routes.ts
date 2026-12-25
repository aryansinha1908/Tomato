import { Router } from 'express';
import { currentUser, requireAuth, requireOwnAccount } from '../../api/middleware/auth.js';
import { limitAccount, limitGuesses, limitSignIns } from '../../api/middleware/rate-limit.js';
import { validate } from '../../shared/validation.js';
import { loginBody, passwordBody, registerBody } from './auth.schema.js';
import { changePassword, deleteAccount, getUser, login, logout, register } from './auth.service.js';

export const authRoutes = Router();

authRoutes.post('/api/auth/register', limitSignIns, async (req, res) => {
  res.status(201).json(await register(validate(registerBody, req.body), { test: req.app.locals.testMode }));
});

authRoutes.post('/api/auth/login', limitSignIns, limitGuesses, limitAccount, async (req, res) => {
  const { email, password } = validate(loginBody, req.body);
  res.json(await login(email, password));
});

authRoutes.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ user: await getUser(currentUser(req).id) });
});

authRoutes.delete('/api/auth/me', requireAuth, requireOwnAccount, async (req, res) => {
  await deleteAccount(currentUser(req).id);
  res.status(204).end();
});

authRoutes.post('/api/auth/logout', requireAuth, requireOwnAccount, async (req, res) => {
  await logout(currentUser(req).id);
  res.status(204).end();
});

authRoutes.post('/api/auth/password', requireAuth, requireOwnAccount, limitAccount, async (req, res) => {
  const input = validate(passwordBody, req.body);
  res.json(await changePassword(currentUser(req).id, input.current, input.new));
});
