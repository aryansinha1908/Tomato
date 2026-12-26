import type { Request, RequestHandler, Response } from 'express';
import { checkAccess, refusePending, refuseShared } from '../../modules/auth/access.js';
import type { Role } from '../../modules/auth/auth.schema.js';
import { type AuthUser, type TokenInfo, verifyTicket, verifyToken } from '../../modules/auth/token.js';
import { ApiError } from '../../shared/errors.js';
import { idParams, validate } from '../../shared/validation.js';
import { limitUser } from './rate-limit.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
    login?: TokenInfo;
  }
}

/**
 * 401 unless the request has a valid token of an account that may still use it, 429 if it sends far too
 * many. Use it before the two below.
 */
export const requireAuth: RequestHandler = async (req, res, next) => {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Send a token: "Authorization: Bearer <token>"');
  }
  await letIn(req, res, verifyToken(token));
  next();
};

/** For live tracking: a browser can't send the header there, so ?ticket= works too. */
export const requireAuthOrTicket: RequestHandler = async (req, res, next) => {
  if (typeof req.query.ticket !== 'string') return requireAuth(req, res, next);
  await letIn(req, res, verifyTicket(req.query.ticket, validate(idParams, req.params).id));
  next();
};

async function letIn(req: Request, res: Response, { user, ...login }: { user: AuthUser } & TokenInfo) {
  req.user = user;
  req.login = login;
  limitUser(req, res);
  await checkAccess(user.id, login, req.app.locals.testMode);
}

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

/** 403 while the account waits for its approval. */
export const requireApproval: RequestHandler = async (req, _res, next) => {
  await refusePending(currentUser(req).id);
  next();
};

/** 403 for the public demo logins. Use it where one visitor could spoil things for the next. */
export const requireOwnAccount: RequestHandler = async (req, _res, next) => {
  await refuseShared(currentUser(req).id);
  next();
};
