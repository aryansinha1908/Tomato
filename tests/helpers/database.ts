import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { RedisMemoryServer } from 'redis-memory-server';
import { migrate } from '../../src/infra/migrate.js';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

// Runs once before all tests: a real, empty, temporary Postgres and Redis. Yours are never touched.
// isolate.ts then gives every test file its own copy.
export default async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'tomato-test-'));
  const port = await freePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'),
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    postgresFlags: ['-c', 'max_connections=300'], // every test file has its own pool
    onLog: () => {},
  });
  await postgres.initialise();
  await postgres.start();
  process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  await migrate(process.env.DATABASE_URL);

  // The first run ever downloads and builds Redis, which takes a minute or two.
  const redis = new RedisMemoryServer({ instance: { args: ['--save', '', '--databases', '64'] } });
  process.env.REDIS_URL = `redis://${await redis.getHost()}:${await redis.getPort()}`;

  return async () => {
    await redis.stop();
    await postgres.stop();
    await rm(dir, { recursive: true, force: true });
  };
}
