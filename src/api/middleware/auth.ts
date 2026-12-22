import type { Request, RequestHandler } from 'express';
import type { Role } from '../../modules/auth/auth.schema.js';
import { verifyToken, type AuthUser } from '../../modules/auth/token.js';
import { ApiError } from '../../shared/errors.js';
import { idParams, validate } from '../../shared/validation.js';
import { limitUser } from './rate-limit.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

/** 401 unless the request has a valid token, 429 if the user sends far too many. Use it before the two below. */
export const requireAuth: RequestHandler = (req, res, next) => {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Send a token: "Authorization: Bearer <token>"');
  }
  req.user = verifyToken(token);
  limitUser(req.user.id, res);
  next();
};

/** The logged-in user. */
export function currentUser(req: Request): AuthUser {
  if (!req.user) throw new ApiError(401, 'UNAUTHENTICATED', 'Log in first');
  return req.user;
}

/** 403 unless the user has one of these roles. */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!roles.includes(currentUser(req).role)) {
      throw new ApiError(403, 'FORBIDDEN', `Only for: ${roles.join(', ')}`);
    }
    next();
  };
}

/** 403 unless the :id in the URL is the user's own, as in /api/riders/:id/location. */
export const requireSelf: RequestHandler = (req, _res, next) => {
  const { id } = validate(idParams, req.params);
  if (id !== currentUser(req).id) {
    throw new ApiError(403, 'FORBIDDEN', 'You can only do this for your own account');
  }
  next();
};
