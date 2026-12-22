import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth, requireRole } from '../../api/middleware/auth.js';
import { ApiError } from '../../shared/errors.js';
import { idParams, validate } from '../../shared/validation.js';
import { createOrderBody, idempotencyKey, listQuery, normalizeOrderBody, statusBody } from './order.schema.js';
import { changeStatus, createOrder, getOrder, listOrders } from './order.service.js';

const keyHeader = z.object({ 'Idempotency-Key': idempotencyKey });

export function orderRoutes({ evalHooks }: { evalHooks: boolean }) {
  const body = createOrderBody({ evalHooks });
  const router = Router();

  router.post('/api/orders', requireAuth, requireRole('customer'), async (req, res) => {
    const key = req.get('idempotency-key');
    if (key === undefined) {
      throw new ApiError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Send an Idempotency-Key header: a new random value per order, reused when retrying it',
      );
    }
    validate(keyHeader, { 'Idempotency-Key': key });
    const input = validate(body, normalizeOrderBody(req.body));
    const { order, replayed } = await createOrder(currentUser(req).id, key, input);
    // A retry gets exactly the answer the first request got, plus this header.
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(201).json(order);
  });

  router.get('/api/orders', requireAuth, async (req, res) => {
    res.json({ orders: await listOrders(currentUser(req), validate(listQuery, req.query)) });
  });

  router.get('/api/orders/:id', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await getOrder(currentUser(req), id));
  });

  router.post('/api/orders/:id/status', requireAuth, async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await changeStatus(currentUser(req), id, validate(statusBody, req.body)));
  });

  return router;
}
