import { expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { serve } from '../helpers/server.js';

const call = serve(createApp({ evalHooks: true }));

it('serves the docs page and the spec', async () => {
  const page = await call('GET', '/docs');
  expect(page.status).toBe(200);
  expect(page.headers.get('content-type')).toContain('text/html');
  const bare = await call('GET', '/');
  expect(bare.body).toBe(page.body); // the bare link leads there too
  const { body } = await call('GET', '/openapi.json');
  expect(Object.keys(body.paths)).toEqual([
    '/health', '/api/auth/register', '/api/auth/login', '/api/auth/me',
    '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/payments/webhook',
    '/api/restaurants', '/api/restaurants/{id}/menu',
    '/api/riders/{id}/location', '/api/riders', '/api/riders/{id}/offers',
    '/api/riders/{id}/offers/{offerId}/accept', '/api/support/ask', '/api/ops/late-orders', '/api/eval/actors',
  ]);
  const login = body.paths['/api/auth/login'].post.requestBody.content['application/json'].schema;
  expect(login.required).toEqual(['email', 'password']);
  expect(login.properties.email.format).toBe('email');
});
