import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

/**
 * Headers for every answer.
 * CORS: a website on another address may call the API. That is safe here, because a login is a token that the
 * website must add itself. With cookies, the browser would add it for any site.
 */
export const commonHeaders: RequestHandler = (req, res, next) => {
  res.set({
    'X-Request-Id': randomUUID(), // also in our log, so a complaint can be matched to what happened
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store', // answers hold tokens and addresses
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Retry-After, Idempotent-Replayed, X-Request-Id',
  });
  if (req.method !== 'OPTIONS') return next();
  // Browsers ask this before sending a token or JSON to another address.
  res.set({
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key, Last-Event-ID',
    'Access-Control-Max-Age': '86400',
  });
  res.status(204).end();
};
