import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth, requireRole } from '../../api/middleware/auth.js';
import { limitOrders, limitReports } from '../../api/middleware/rate-limit.js';
import { ApiError } from '../../shared/errors.js';
import { idParams, validate } from '../../shared/validation.js';
import {
  createOrderBody,
  idempotencyKey,
  listQuery,
  normalizeOrderBody,
  refuseUnknown,
  removeRiderBody,
  reportBody,
  statusBody,
} from './order.schema.js';
import { changeStatus, createOrder, getOrder, listOrders, listReports, removeRider, reportOrder } from './order.service.js';

const keyHeader = z.object({ 'Idempotency-Key': idempotencyKey });

export function orderRoutes({ evalHooks }: { evalHooks: boolean }) {
  const body = createOrderBody({ evalHooks });
  const router = Router();

  router.post('/api/orders', requireAuth, requireRole('customer'), limitOrders, async (req, res) => {
    const key = req.get('idempotency-key');
    if (key === undefined) {
      throw new ApiError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Send an Idempotency-Key header: a new random value per order, reused when retrying it',
      );
    }
    validate(keyHeader, { 'Idempotency-Key': key });
    const { body: sent, unknown } = normalizeOrderBody(req.body);
    if (!evalHooks) refuseUnknown(unknown);
    const input = validate(body, sent);
    const { order, replayed } = await createOrder(currentUser(req), key, input, evalHooks);
    // A retry gets the same order, as it is by now, plus this header.
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(201).json(unknown.length ? { ...order, ignored_fields: unknown.slice(0, 20) } : order);
  });

  router.get('/api/orders', requireAuth, async (req, res) => {
    res.json(await listOrders(currentUser(req), validate(listQuery, req.query)));
  });

  router.get('/api/orders/:id', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await getOrder(currentUser(req), id));
  });

  router.post('/api/orders/:id/status', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await changeStatus(currentUser(req), id, validate(statusBody, req.body)));
  });

  router.post('/api/orders/:id/unassign', requireAuth, requireRole('rider', 'admin'), async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await removeRider(currentUser(req), id, validate(removeRiderBody, req.body ?? {})));
  });

  router.post('/api/orders/:id/report', requireAuth, requireRole('customer'), limitReports, async (req, res) => {
    const { id } = validate(idParams, req.params);
    await reportOrder(currentUser(req), id, validate(reportBody, req.body).message);
    res.status(202).json({ received: true });
  });

  router.get('/api/orders/:id/reports', requireAuth, requireRole('customer'), async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json({ reports: await listReports(currentUser(req), id) });
  });

  return router;
}
