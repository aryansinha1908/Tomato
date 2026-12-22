import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ApiError } from '../../shared/errors.js';

export const notFound: RequestHandler = (req) => {
  throw new ApiError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`);
};

// Express itself throws these, for example for broken JSON or a body that is too large.
function fromExpress(err: { status?: unknown; type?: unknown }): ApiError | undefined {
  if (err.type === 'entity.parse.failed') return new ApiError(400, 'INVALID_JSON', 'The body is not valid JSON');
  if (err.type === 'entity.too.large') return new ApiError(413, 'BODY_TOO_LARGE', 'The body is too large');
  if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    return new ApiError(err.status, 'BAD_REQUEST', 'The request could not be read');
  }
  return undefined;
}

// The one place errors become responses, so they all look the same.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  let known = err instanceof ApiError ? err : fromExpress(err ?? {});
  if (!known) {
    console.error(`${req.method} ${req.path} failed:`, err); // for us, never for the caller
    known = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  if (known.status === 401) res.set('WWW-Authenticate', 'Bearer');
  res.status(known.status).json({
    error: { code: known.code, message: known.message, details: known.details },
  });
};
