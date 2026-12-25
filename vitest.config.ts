import { configDefaults, defineConfig } from 'vitest/config';

const RACE = 'tests/dispatch/race.test.ts';

export default defineConfig({
  test: {
    globalSetup: './tests/helpers/database.ts',
    setupFiles: './tests/helpers/isolate.ts',
    maxWorkers: 6, // some tests also start worker processes
    testTimeout: 20_000, // checking a password is slow on purpose, and even slower on a small machine
    env: {
      NODE_ENV: 'test',
      WEBHOOK_SECRET: 'only-for-tests-webhook',
      JWT_SECRET: 'only-for-tests-only-for-tests-only-for-tests',
    },
    // The race test gives riders only a moment to answer. If 30 other files want the processor at the same
    // time, everyone is late and it never ends. So it runs alone, after the others.
    projects: [
      { extends: true, test: { name: 'all', exclude: [...configDefaults.exclude, RACE], sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'race', include: [RACE], sequence: { groupOrder: 2 } } },
    ],
  },
});
