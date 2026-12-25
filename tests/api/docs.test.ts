import { expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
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
  expect(page.headers.get('content-security-policy')).toContain("script-src https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/ 'sha256-");
  const login = body.paths['/api/auth/login'].post.requestBody.content['application/json'].schema;
  expect(login.required).toEqual(['email', 'password']);
  expect(login.properties.email.format).toBe('email');
});

const sources = async () => {
  const dir = new URL('../../src/', import.meta.url);
  const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith('.ts') && !f.startsWith('docs'));
  return (await Promise.all(files.map((f) => readFile(new URL(f, dir), 'utf8')))).join('\n');
};

it('every route is in the docs, and nothing else', async () => {
  const { body } = await call('GET', '/openapi.json');
  const documented = Object.entries(body.paths).flatMap(([path, methods]) => Object.keys(methods as object).map((m) => `${m} ${path}`));
  const routes = [...(await sources()).matchAll(/(?:router|Routes)\.(get|post|patch|delete)\(\s*'([^']+)'/g)];
  const inCode = routes.map(([, method, path]) => `${method} ${path!.replace(/:(\w+)/g, '{$1}')}`);
  expect(inCode.length).toBeGreaterThan(30);
  expect(inCode.sort()).toEqual(documented.sort());
});

it('every error code is explained', async () => {
  const spec = JSON.stringify((await call('GET', '/openapi.json')).body);
  const codes = new Set([...(await sources()).matchAll(/new ApiError\(\s*(?:\d+|\w+\.status),\s*'([A-Z_]+)'/g)].map((m) => m[1]!));
  expect(codes.size).toBeGreaterThan(40);
  expect([...codes].filter((code) => !spec.includes(code))).toEqual([]);
});
