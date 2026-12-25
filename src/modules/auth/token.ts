import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { ApiError } from '../../shared/errors.js';
import { id } from '../../shared/validation.js';
import { role, type Role } from './auth.schema.js';

export type AuthUser = { id: string; role: Role };

// `v` is the account's token_version when the token was made. See access.ts.
const claims = z.object({ sub: id, role, v: z.number().int().default(0), aud: z.undefined().optional() });

export function signToken(user: AuthUser & { token_version?: number }): string {
  return jwt.sign({ role: user.role, v: user.token_version ?? 0 }, config.JWT_SECRET, {
    subject: user.id,
    algorithm: 'HS256',
    expiresIn: '24h',
  });
}

export function verifyToken(token: string): { user: AuthUser; version: number } {
  try {
    // Name the algorithm ourselves. Never trust the one written in the token.
    const payload = claims.parse(jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }));
    return { user: { id: payload.sub, role: payload.role }, version: payload.v };
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'The token is not valid or has expired');
  }
}

// ---------- tickets for live tracking ----------

// A browser's EventSource can't send a header, so its login must be in the URL, and URLs end up in logs.
// A ticket is made for that: it opens one order's stream and nothing else, and only for an hour.
const TICKET = 'track';
const ticketClaims = claims.extend({ aud: z.literal(TICKET), order: id });

export const signTicket = (user: AuthUser, version: number, orderId: string): string =>
  jwt.sign({ role: user.role, v: version, order: orderId }, config.JWT_SECRET, {
    subject: user.id,
    audience: TICKET, // a login token has no audience, so neither can be used as the other
    algorithm: 'HS256',
    expiresIn: '1h',
  });

export function verifyTicket(ticket: string, orderId: string): { user: AuthUser; version: number } {
  try {
    const payload = ticketClaims.parse(jwt.verify(ticket, config.JWT_SECRET, { algorithms: ['HS256'], audience: TICKET }));
    if (payload.order !== orderId) throw new Error('For another order');
    return { user: { id: payload.sub, role: payload.role }, version: payload.v };
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'The ticket is not valid for this order or has expired. Get a new one');
  }
}
