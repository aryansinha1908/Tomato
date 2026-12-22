import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './tests/helpers/database.ts',
    setupFiles: './tests/helpers/isolate.ts',
    maxWorkers: 6, // some tests also start worker processes
    env: {
      NODE_ENV: 'test',
      WEBHOOK_SECRET: 'only-for-tests-webhook',
      JWT_SECRET: 'only-for-tests-only-for-tests-only-for-tests',
    },
  },
});
