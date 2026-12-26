import { describe, expect, it } from 'vitest';
import { checkHealth } from '../../src/modules/health/health.service.js';

const up = async () => 'ok';
const broken = async () => {
  throw new Error('connection refused');
};
const hangs = () => new Promise(() => {});

describe('checkHealth', () => {
  it('is ok when both are up', async () => {
    expect(await checkHealth({ postgres: up, redis: up })).toEqual({
      status: 'ok',
      postgres: 'up',
      redis: 'up',
      dispatch: 'ok',
    });
  });

  it('says which one is down', async () => {
    expect(await checkHealth({ postgres: broken, redis: up })).toEqual({
      status: 'unavailable',
      postgres: 'down',
      redis: 'up',
      dispatch: 'ok',
    });
  });

  it('says when nobody is looking for riders, but stays ok: the API itself works', async () => {
    expect(await checkHealth({ postgres: up, redis: up, dispatchStalled: async () => true })).toMatchObject({ status: 'ok', dispatch: 'stalled' });
    expect(await checkHealth({ postgres: up, redis: up, dispatchStalled: broken })).toMatchObject({ status: 'ok', dispatch: 'unknown' });
  });

  it('answers even if a check never finishes', async () => {
    expect(await checkHealth({ postgres: up, redis: hangs }, 20)).toMatchObject({ redis: 'down' });
  });
});
