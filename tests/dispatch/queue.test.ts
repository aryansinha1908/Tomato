import { Worker } from 'bullmq';
import { RedisMemoryServer } from 'redis-memory-server';
import { expect, it, vi } from 'vitest';
import { freePort } from '../helpers/database.js';

// This file has its own Redis, so it can turn it off and on.
it('dispatch jobs work again after Redis was down, whether at startup or later', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const port = await freePort();
  process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
  const { blockingRedis } = await import('../../src/infra/redis.js');
  const { enqueueDispatch, QUEUE } = await import('../../src/modules/dispatch/dispatch.queue.js');
  const server = new RedisMemoryServer({ instance: { port, args: ['--save', ''] } });
  const startRedis = async () => {
    await server.start();
    expect(await server.getPort()).toBe(port);
  };
  const succeeds = (orderId: string) =>
    expect.poll(() => enqueueDispatch(orderId).then(() => 'ok', () => 'failed'), { timeout: 10_000 }).toBe('ok');

  // Down when the API starts.
  await expect(enqueueDispatch('a')).rejects.toThrow();
  await expect(enqueueDispatch('a')).rejects.toThrow();
  await startRedis();
  await succeeds('b');

  // A running worker survives it too.
  const done: string[] = [];
  const connection = blockingRedis();
  const worker = new Worker(QUEUE, async (job) => void done.push(job.data.orderId), { connection, drainDelay: 60 });
  worker.on('error', () => {});
  await expect.poll(() => done, { timeout: 5_000 }).toContain('b');

  await server.stop();
  await expect(enqueueDispatch('c')).rejects.toThrow();
  await startRedis();
  await succeeds('d');
  await expect.poll(() => done, { timeout: 10_000 }).toContain('d');

  await worker.close();
  connection.disconnect();
  await server.stop();
}, 40_000);
