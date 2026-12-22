import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../../shared/errors.js';

// X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

const MAX_AGE_S = 5 * 60;

function hmac(secret: string, t: string, rawBody: Buffer): Buffer {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
}

/** Makes the header, as the payment provider would. Used by the mock provider and the tests. */
export function sign(secret: string, rawBody: Buffer, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${hmac(secret, String(t), rawBody).toString('hex')}`;
}

/** 401 unless the provider signed exactly these bytes within the last 5 minutes. */
export function verifySignature(secret: string, header: string | undefined, rawBody: Buffer): void {
  const parts = new Map((header ?? '').split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = parts.get('t') ?? '';
  const v1 = parts.get('v1') ?? '';
  // A SHA-256 is always 64 hex characters. timingSafeEqual throws if the lengths differ.
  if (!/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/i.test(v1)) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Send X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>');
  }
  // === stops at the first wrong character, so its timing reveals how much of a guess was right.
  if (!timingSafeEqual(hmac(secret, t, rawBody), Buffer.from(v1, 'hex'))) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'The signature does not match the body');
  }
  // t is part of what was signed, so an attacker can't make an old message look new.
  if (Math.abs(Date.now() / 1000 - Number(t)) > MAX_AGE_S) {
    throw new ApiError(401, 'SIGNATURE_EXPIRED', 'The signature timestamp is more than 5 minutes off');
  }
}
