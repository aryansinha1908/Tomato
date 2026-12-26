import { type RequestHandler, Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../api/middleware/auth.js';
import { idParams, validate } from '../../shared/validation.js';
import { historyQuery, problemParams, problemQuery, refundBody, refundParams, resolveBody, userQuery, userStatusBody } from './ops.schema.js';
import { accountHistory, listProblems, listUsers, orderHistory, recordRefund, removeRefund, resolveProblem, setUserStatus, stats } from './ops.service.js';

export const opsRoutes = Router();
const admin: RequestHandler[] = [requireAuth, requireRole('admin')];

opsRoutes.get('/api/ops/problems', ...admin, async (req, res) => {
  res.json(await listProblems(validate(problemQuery, req.query)));
});

opsRoutes.post('/api/ops/problems/:id/resolve', ...admin, async (req, res) => {
  const { id } = validate(problemParams, req.params);
  res.json(await resolveProblem(currentUser(req), id, validate(resolveBody, req.body ?? {})));
});

opsRoutes.get('/api/ops/users', ...admin, async (req, res) => {
  res.json(await listUsers(currentUser(req), validate(userQuery, req.query)));
});

opsRoutes.post('/api/ops/users/:id/status', ...admin, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json(await setUserStatus(currentUser(req), id, validate(userStatusBody, req.body)));
});

opsRoutes.get('/api/ops/users/:id/history', ...admin, async (req, res) => {
  res.json({ events: await accountHistory(validate(idParams, req.params).id) });
});

opsRoutes.get('/api/ops/orders/:id/history', ...admin, async (req, res) => {
  res.json(await orderHistory(validate(idParams, req.params).id, validate(historyQuery, req.query).before));
});

opsRoutes.post('/api/ops/orders/:id/refund', ...admin, async (req, res) => {
  const { id } = validate(idParams, req.params);
  res.json(await recordRefund(currentUser(req), id, validate(refundBody, req.body)));
});

opsRoutes.delete('/api/ops/orders/:id/refund/:refundId', ...admin, async (req, res) => {
  const { id, refundId } = validate(refundParams, req.params);
  res.json(await removeRefund(currentUser(req), id, refundId));
});

opsRoutes.get('/api/ops/stats', ...admin, async (_req, res) => {
  res.json(await stats());
});
