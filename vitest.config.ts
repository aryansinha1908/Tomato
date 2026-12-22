import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './tests/helpers/database.ts',
    env: {
      NODE_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:1', // nothing here uses Redis yet
      JWT_SECRET: 'only-for-tests-only-for-tests-only-for-tests',
    },
  },
});
