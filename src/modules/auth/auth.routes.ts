import { Router } from 'express';
import { currentUser, requireAuth, requireOwnAccount } from '../../api/middleware/auth.js';
import { limitAccount, limitGuesses, limitSignIns } from '../../api/middleware/rate-limit.js';
import { validate } from '../../shared/validation.js';
import { deleteBody, loginBody, logoutBody, passwordBody, refuseEasy, registerBody } from './auth.schema.js';
import { tidyDemo } from '../eval/demo-logins.js';
import { isShared, refuseShared } from './access.js';
import { changePassword, deleteAccount, getUser, login, logout, logoutEverywhere, register } from './auth.service.js';

export const authRoutes = Router();

authRoutes.post('/api/auth/register', limitSignIns, async (req, res) => {
  const { testMode } = req.app.locals;
  const input = validate(registerBody, req.body);
  if (!testMode) refuseEasy('password', input.password);
  res.status(201).json(await register(input, { test: testMode }));
});

authRoutes.post('/api/auth/login', limitSignIns, limitGuesses, limitAccount, async (req, res) => {
  const { email, password } = validate(loginBody, req.body);
  const session = await login(email, password);
  if (await isShared(session.user.id)) await tidyDemo(session.user);
  res.json(session);
});

authRoutes.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ user: await getUser(currentUser(req).id) });
});

// A borrowed phone isn't enough: it takes the password too.
authRoutes.delete('/api/auth/me', requireAuth, requireOwnAccount, limitAccount, async (req, res) => {
  await deleteAccount(currentUser(req), validate(deleteBody, req.body ?? {}).password);
  res.status(204).end();
});

authRoutes.post('/api/auth/logout', requireAuth, async (req, res) => {
  const { id } = currentUser(req);
  const { tokenId } = req.login!;
  const { everywhere } = validate(logoutBody, req.body ?? {});
  if (everywhere || !tokenId) {
    await refuseShared(id); // it would throw out everyone else who uses the demo login
    await logoutEverywhere(id);
  } else await logout(id, tokenId);
  res.status(204).end();
});

authRoutes.post('/api/auth/password', requireAuth, requireOwnAccount, limitAccount, async (req, res) => {
  const input = validate(passwordBody, req.body);
  if (!req.app.locals.testMode) refuseEasy('new', input.new);
  res.json(await changePassword(currentUser(req).id, input.current, input.new));
});
