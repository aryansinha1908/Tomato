import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://user:s3cret@localhost:5432/tomato',
  REDIS_URL: 'redis://localhost:6379',
};

describe('parseConfig', () => {
  it('fills in defaults', () => {
    expect(parseConfig(valid)).toMatchObject({ PORT: 3000, NODE_ENV: 'development' });
  });

  it('names every missing variable', () => {
    expect(() => parseConfig({})).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  });

  it("rejects Upstash's REST URL, which only works over HTTP", () => {
    expect(() => parseConfig({ ...valid, REDIS_URL: 'https://x.upstash.io' })).toThrow(/REDIS_URL/);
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
