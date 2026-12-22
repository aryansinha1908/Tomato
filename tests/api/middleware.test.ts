import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { requireAuth, requireRole, requireSelf } from '../../src/api/middleware/auth.js';
import { errorHandler } from '../../src/api/middleware/errors.js';
import { signToken } from '../../src/modules/auth/token.js';
import { serve } from '../helpers/server.js';

const rider = '3f0c5c1e-6a51-4a0e-9d57-0c3a2d1b7e11';
const other = '8d1f0b52-58a5-4c55-a3e7-7f6a3c1f2b22';

// No real route uses requireRole and requireSelf until M3, so test them on a small app.
const small = express();
small.get('/riders/:id', requireAuth, requireRole('rider'), requireSelf, (_req, res) => void res.json({ ok: true }));
small.get('/crash', () => {
  throw new Error('password=s3cret');
});
small.use(errorHandler);

describe('roles and ownership', () => {
  const call = serve(small);
  const token = signToken({ id: rider, role: 'rider' });

  it('lets a rider reach their own record', async () => {
    expect((await call('GET', `/riders/${rider}`, { token })).status).toBe(200);
  });
  it("blocks another rider's record", async () => {
    expect((await call('GET', `/riders/${other}`, { token })).status).toBe(403);
  });
  it('blocks the wrong role', async () => {
    const customer = signToken({ id: rider, role: 'customer' });
    expect((await call('GET', `/riders/${rider}`, { token: customer })).status).toBe(403);
  });
  it('answers 400 for a malformed id', async () => {
    expect((await call('GET', '/riders/abc', { token })).status).toBe(400);
  });
  it('hides the details of an unexpected error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('GET', '/crash');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('s3cret');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('error format', () => {
  const call = serve(createApp({ evalHooks: false }));

  it.each([
    ['unknown route', 'GET', '/nope', undefined, 404, 'NOT_FOUND'],
    ['broken JSON', 'POST', '/api/auth/login', '{"email":', 400, 'INVALID_JSON'],
    ['no body', 'POST', '/api/auth/login', undefined, 400, 'VALIDATION_ERROR'],
    ['huge body', 'POST', '/api/auth/login', JSON.stringify('x'.repeat(200_000)), 413, 'BODY_TOO_LARGE'],
    ['broken URL encoding', 'GET', '/%E0%A4%A', undefined, 404, 'NOT_FOUND'],
  ])('is the same for: %s', async (_name, method, path, raw, status, code) => {
    const res = await call(method, path, { raw });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({
      error: { code, message: expect.any(String), details: expect.any(Array) },
    });
  });
});
