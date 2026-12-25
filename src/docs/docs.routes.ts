import { createHash } from 'node:crypto';
import { Router } from 'express';
import { buildOpenApi } from './openapi.js';

// The browser checks each file against its hash, so a tampered CDN file won't run.
const cdn = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0';
const start = "SwaggerUIBundle({ url: '/openapi.json', dom_id: '#docs' });";
const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Tomato Live API</title>
  <link rel="stylesheet" href="${cdn}/swagger-ui.css" crossorigin="anonymous"
    integrity="sha384-z/AtSaOHGn5MJ5auAHXUypohywlIWLBZo1jeGmhdpVIbCnFhxAH92cwdV41oyINc">
</head>
<body>
  <div id="docs"></div>
  <script src="${cdn}/swagger-ui-bundle.js" crossorigin="anonymous"
    integrity="sha384-fUpRgC19yPykTqzdrUbdAg8NTiu16NEKf9U12J+IJWCg8/1mEI8f2+PEIz60Wyd+"></script>
  <script>${start}</script>
</body>
</html>`;

// Only the two files above and our one line may run here. People paste their tokens into this page.
const policy = [
  "default-src 'none'",
  `script-src ${cdn}/ 'sha256-${createHash('sha256').update(start).digest('base64')}'`,
  `style-src ${cdn}/ 'unsafe-inline'`, // Swagger sets styles from its script
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function docsRoutes(options: { evalHooks: boolean }) {
  const spec = buildOpenApi(options);
  const router = Router();
  router.get('/openapi.json', (_req, res) => void res.json(spec));
  router.get('/', (_req, res) => res.redirect('/docs')); // whoever opens the bare link should see something useful
  router.get('/docs', (_req, res) => void res.set('Content-Security-Policy', policy).type('html').send(page));
  return router;
}
