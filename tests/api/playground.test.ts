import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { serve } from '../helpers/server.js';

describe('the test page', () => {
  const on = serve(createApp({ evalHooks: true }));
  const off = serve(createApp({ evalHooks: false }));

  it.each([
    ['/playground', 'text/html'],
    ['/playground/app.js', 'text/javascript'],
    ['/playground/style.css', 'text/css'],
  ])('serves %s in test mode only', async (path, type) => {
    const res = await on('GET', path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(type);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await off('GET', path)).status).toBe(404);
  });
});
