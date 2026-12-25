import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config/schema.js';

const valid = {
  DATABASE_URL: 'postgres://user:s3cret@localhost:5432/tomato',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  WEBHOOK_SECRET: 'w'.repeat(16),
};

describe('parseConfig', () => {
  it('fills in defaults', () => {
    expect(parseConfig(valid)).toMatchObject({ PORT: 3000, NODE_ENV: 'development', OFFER_TTL_MS: 30_000 });
  });

  it('names every missing variable', () => {
    expect(() => parseConfig({})).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  });

  it("rejects Upstash's REST URL, which only works over HTTP", () => {
    expect(() => parseConfig({ ...valid, REDIS_URL: 'https://x.upstash.io' })).toThrow(/REDIS_URL/);
  });

  it('keeps the eval hooks off unless turned on', () => {
    expect(parseConfig(valid).EVAL_HOOKS_ENABLED).toBe(false);
    expect(parseConfig({ ...valid, EVAL_HOOKS_ENABLED: 'false' }).EVAL_HOOKS_ENABLED).toBe(false);
    expect(parseConfig({ ...valid, EVAL_HOOKS_ENABLED: 'true' }).EVAL_HOOKS_ENABLED).toBe(true);
  });

  it('rejects a short JWT secret, which could be guessed', () => {
    expect(() => parseConfig({ ...valid, JWT_SECRET: 'secret' })).toThrow(/JWT_SECRET/);
  });

  it("only accepts the judges' public webhook secret in test mode", () => {
    const secret = { ...valid, WEBHOOK_SECRET: 'whsec_aiopen_r2_test' };
    expect(() => parseConfig(secret)).toThrow(/WEBHOOK_SECRET.*public/);
    expect(parseConfig({ ...secret, EVAL_HOOKS_ENABLED: 'true' }).WEBHOOK_SECRET).toBe('whsec_aiopen_r2_test');
  });

  it('makes the TLS check explicit in Neon URLs, and changes nothing else', () => {
    const neon = 'postgresql://user:p%40ss@x.neon.tech/db?channel_binding=require&sslmode=require';
    expect(parseConfig({ ...valid, DATABASE_URL: neon }).DATABASE_URL).toBe(
      'postgresql://user:p%40ss@x.neon.tech/db?channel_binding=require&sslmode=verify-full',
    );
    expect(parseConfig(valid).DATABASE_URL).toBe(valid.DATABASE_URL);
  });

  it('never prints a value, because it may hold a password', () => {
    let message = '';
    try {
      parseConfig({ ...valid, DATABASE_URL: 'mysql://user:s3cret@localhost/tomato' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('s3cret');
  });
});
