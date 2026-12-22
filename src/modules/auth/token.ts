import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { ApiError } from '../../shared/errors.js';
import { id } from '../../shared/validation.js';
import { role, type Role } from './auth.schema.js';

export type AuthUser = { id: string; role: Role };

const claims = z.object({ sub: id, role });

export function signToken(user: AuthUser): string {
  return jwt.sign({ role: user.role }, config.JWT_SECRET, {
    subject: user.id,
    algorithm: 'HS256',
    expiresIn: '24h',
  });
}

export function verifyToken(token: string): AuthUser {
  try {
    // Name the algorithm ourselves. Never trust the one written in the token.
    const payload = claims.parse(jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }));
    return { id: payload.sub, role: payload.role };
  } catch {
    throw new ApiError(401, 'UNAUTHENTICATED', 'The token is not valid or has expired');
  }
}
