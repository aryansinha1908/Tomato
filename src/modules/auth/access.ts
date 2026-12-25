import { pool } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import type { UserStatus } from './auth.schema.js';

// A token says who someone was when they logged in. Whether they may still do anything is in Postgres.
// Asking on every request would be slow, so each process remembers the answer for 30 seconds. That is
// also the longest that logging out or being blocked can take to reach every process.

type Access = { status: UserStatus; token_version: number; is_test: boolean; is_shared: boolean };
// The README gives these logins to everyone (see eval/demo-logins.ts).
const SHARED = "coalesce(email, '') ~ '^demo[.](customer|restaurant|rider|admin)@example[.]com$'";
const REMEMBER_MS = 30_000;
const remembered = new Map<string, { at: number; access: Promise<Access | undefined> }>();

function accessOf(userId: string): Promise<Access | undefined> {
  const saved = remembered.get(userId);
  if (saved && Date.now() - saved.at < REMEMBER_MS) return saved.access;
  if (remembered.size >= 10_000) remembered.clear();
  // Remembers the promise, not the row, so 100 requests at once still make one query.
  const access = pool
    .query<Access>(`SELECT status, token_version, is_test, ${SHARED} AS is_shared FROM users WHERE id = $1`, [userId])
    .then(({ rows }) => rows[0]);
  access.catch(() => remembered.delete(userId)); // don't remember a failure
  remembered.set(userId, { at: Date.now(), access });
  return access;
}

/** Call this after changing any of these columns. */
export const forgetAccess = (userId: string): void => void remembered.delete(userId);

/** Throws unless this account may still use a token of this version. */
export async function checkAccess(userId: string, tokenVersion: number, testMode: boolean): Promise<void> {
  let access = await accessOf(userId);
  if (access && tokenVersion > access.token_version) {
    // Newer than what we remember: they just logged in again, through another process.
    forgetAccess(userId);
    access = await accessOf(userId);
  }
  if (!access || access.token_version !== tokenVersion) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'You are logged out. Log in again');
  }
  if (access.is_test && !testMode) throw new ApiError(401, 'UNAUTHENTICATED', 'Test accounts are switched off');
  if (access.status === 'blocked') throw new ApiError(403, 'ACCOUNT_BLOCKED', 'This account is blocked');
}

export const isShared = async (userId: string): Promise<boolean> => (await accessOf(userId))?.is_shared ?? false;

/** One visitor mustn't be able to spoil a demo login for the next one. */
export async function refuseShared(userId: string): Promise<void> {
  if (await isShared(userId)) {
    throw new ApiError(403, 'SHARED_ACCOUNT', 'Many people use this demo login, so this is not possible with it. Register your own account');
  }
}
