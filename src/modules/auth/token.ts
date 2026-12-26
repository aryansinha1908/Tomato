import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { ApiError } from '../../shared/errors.js';
import { id } from '../../shared/validation.js';
import { role, type Role } from './auth.schema.js';

export type AuthUser = { id: string; role: Role };
/** Which token it is. `version` is the account's token_version when it was made, see access.ts. */
export type TokenInfo = { version: number; tokenId?: string | undefined };

const claims = z.object({ sub: id, role, v: z.number().int().default(0), jti: id.optional(), aud: z.undefined().optional() });
const read = (payload: z.output<typeof claims> | z.output<typeof ticketClaims>): { user: AuthUser } & TokenInfo => ({
  user: { id: payload.sub, role: payload.role },
  version: payload.v,
  tokenId: payload.jti,
});

export const TOKEN_HOURS = 24;

export function signToken(user: AuthUser & { token_version?: number }): string {
  return jwt.sign({ role: user.role, v: user.token_version ?? 0 }, config.JWT_SECRET, {
    subject: user.id,
    jwtid: randomUUID(), // so that logging out can end this one token and not all of them
    algorithm: 'HS256',
    expiresIn: `${TOKEN_HOURS}h`,
  });
}

export function verifyToken(token: string): { user: AuthUser } & TokenInfo {
  try {
    // Name the algorithm ourselves. Never trust the one written in the token.
    return read(claims.parse(jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] })));
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'The token is not valid or has expired');
  }
}

// ---------- tickets for live tracking ----------

// A browser's EventSource can't send a header, so its login must be in the URL, and URLs end up in logs.
// A ticket is made for that: it opens one order's stream and nothing else, and only for an hour.
const TICKET = 'track';
const ticketClaims = claims.extend({ aud: z.literal(TICKET), order: id });

export const signTicket = (user: AuthUser, { version, tokenId }: TokenInfo, orderId: string): string =>
  jwt.sign({ role: user.role, v: version, order: orderId }, config.JWT_SECRET, {
    subject: user.id,
    ...(tokenId && { jwtid: tokenId }), // the same as the login's, so logging out ends the ticket too
    audience: TICKET, // a login token has no audience, so neither can be used as the other
    algorithm: 'HS256',
    expiresIn: '1h',
  });

export function verifyTicket(ticket: string, orderId: string): { user: AuthUser } & TokenInfo {
  try {
    const payload = ticketClaims.parse(jwt.verify(ticket, config.JWT_SECRET, { algorithms: ['HS256'], audience: TICKET }));
    if (payload.order !== orderId) throw new Error('For another order');
    return read(payload);
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'The ticket is not valid for this order or has expired. Get a new one');
  }
}
