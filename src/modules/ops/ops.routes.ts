import { type RequestHandler, Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../api/middleware/auth.js';
import { idParams, validate } from '../../shared/validation.js';
import { problemParams, problemQuery, refundBody, resolveBody, userQuery, userStatusBody } from './ops.schema.js';
import { listProblems, listUsers, orderHistory, recordRefund, resolveProblem, setUserStatus } from './ops.service.js';

export const opsRoutes = Router();
const admin: RequestHandler[] = [requireAuth, requireRole('admin')];

opsRoutes.get('/api/ops/problems', ...admin, async (req, res) => {
  res.json(await listProblems(validate(problemQuery, req.query)));
});

opsRoutes.post('/api/ops/problems/:id/resolve', ...admin, async (req, res) => {
  const { note } = validate(resolveBody, req.body ?? {});
  res.json(await resolveProblem(currentUser(req), validate(problemParams, req.params).id, note));
});

opsRoutes.get('/api/ops/users', ...admin, async (req, res) => {
  res.json(await listUsers(currentUser(req), validate(userQuery, req.query)));
});

opsRoutes.post('/api/ops/users/:id/status', ...admin, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json(await setUserStatus(currentUser(req), id, validate(userStatusBody, req.body)));
});

opsRoutes.get('/api/ops/orders/:id/history', ...admin, async (req, res) => {
  res.json({ events: await orderHistory(validate(idParams, req.params).id) });
});

opsRoutes.post('/api/ops/orders/:id/refund', ...admin, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json(await recordRefund(currentUser(req), id, validate(refundBody, req.body)));
});
