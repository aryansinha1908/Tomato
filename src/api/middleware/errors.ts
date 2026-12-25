import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ApiError } from '../../shared/errors.js';

export const notFound: RequestHandler = (req) => {
  throw new ApiError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`);
};

// Bad requests that Express or Postgres noticed before we did, such as broken JSON.
function known4xx(err: { status?: unknown; type?: unknown; code?: unknown }): ApiError | undefined {
  if (err.type === 'entity.parse.failed') return new ApiError(400, 'INVALID_JSON', 'The body is not valid JSON');
  if (err.type === 'entity.too.large') return new ApiError(413, 'BODY_TOO_LARGE', 'The body is too large');
  if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    return new ApiError(err.status, 'BAD_REQUEST', 'The request could not be read');
  }
  // Postgres text can't hold the character \u0000, which JSON allows.
  if (err.code === '22021' || err.code === '22P05') return new ApiError(400, 'INVALID_TEXT', 'Text contains a character we cannot store');
  return undefined;
}

// Postgres can't be reached, is overloaded, or took too long. Trying again later helps, so say that.
const DB_CODES = /^(08...|53...|57014|57P0.|55P03|25P03|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)$/;
const DB_MESSAGES = /timeout exceeded when trying to connect|connection terminated|query read timeout/i;
const isOutage = (err: { code?: unknown; message?: unknown }) =>
  DB_CODES.test(String(err.code)) || DB_MESSAGES.test(String(err.message));

// Someone may be guessing passwords, forging payments or trying other people's orders, so these leave a line.
const SUSPICIOUS = new Set([401, 403, 429]);

// The one place errors become responses, so they all look the same.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  let known = err instanceof ApiError ? err : known4xx(err ?? {});
  const what = `${req.method} ${req.path}`;
  const who = `request ${res.get('X-Request-Id') ?? '-'}, user ${req.user?.id ?? '-'}, address ${req.ip ?? '-'}`;
  if (!known) {
    console.error(`${what} failed (${who}):`, err); // for us, never for the caller
    known = isOutage(err ?? {})
      ? new ApiError(503, 'UNAVAILABLE', 'We cannot do this right now. Please try again in a moment')
      : new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong');
  } else if (SUSPICIOUS.has(known.status)) {
    console.warn(`Refused ${what}: ${known.code} (${who})`);
  }
  if (known.status === 503) res.set('Retry-After', '2');
  if (known.status === 401) res.set('WWW-Authenticate', 'Bearer');
  res.status(known.status).json({
    error: { code: known.code, message: known.message, details: known.details },
  });
};
