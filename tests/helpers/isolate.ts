import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pg from 'pg';

// Runs before each test file: its own copy of the empty database, and its own Redis database.
// Files run at the same time, and the sweep acts on every waiting order it can see.
const name = `test_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.DATABASE_URL!);

const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/template1' }).href });
await admin.connect();
await admin.query(`CREATE DATABASE ${name} TEMPLATE postgres`);
await admin.end();
url.pathname = `/${name}`;
process.env.DATABASE_URL = url.href;

process.env.REDIS_URL = `${process.env.REDIS_URL}/${process.env.VITEST_POOL_ID}`;
const redis = new Redis(process.env.REDIS_URL);
await redis.flushdb();
redis.disconnect();
