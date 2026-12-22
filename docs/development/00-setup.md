# Setup

**Goal:** an app that starts, checks its settings, creates its tables and reports its health.

## Understand first
- **Two processes, one codebase.** `src/api/main.ts` answers HTTP. `src/worker/main.ts` runs background jobs. A slow job can't slow down requests.
- **Environment variables.** Settings and secrets live outside the code. The app refuses to start if one is missing.
- **Connection pool.** Opening a database connection is slow, so we keep a few open and share them.
- **Migrations.** Numbered SQL files, applied once each, so every database has the same tables.

## Done
- [x] TypeScript, Express, Zod, `pg`, `ioredis` and Vitest on Node 24.
- [x] `src/config/`: checks environment variables. Error messages never print their values.
- [x] `src/infra/postgres.ts`, `src/infra/redis.ts`: the shared connections.
- [x] `GET /health`: 200 if Postgres and Redis answer, otherwise 503 naming the one that's down.
- [x] `src/worker/main.ts`: connects, but has no jobs until M4.
- [x] `src/infra/shutdown.ts`: finishes current work on SIGTERM, then exits.
- [x] `scripts/migrate.ts` and `migrations/001_init.sql` (a copy of `reference/schema.sql`).

## Where files go
```
src/api/       the HTTP process: Express app and startup
src/worker/    the background process
src/config/    environment variables
src/infra/     connections and shutdown, shared by both processes
src/shared/    errors and validation used everywhere
src/docs/      the /docs page and API description
src/modules/   one folder per feature: health, auth and eval now; orders and dispatch later
scripts/       commands you run by hand
migrations/    numbered SQL files
tests/         one folder per area of src
```
In a module, `*.routes.ts` handles HTTP and `*.service.ts` holds the logic, so the logic can be tested without a server.

## Left for you
- [x] Create a free Neon database and a free Upstash Redis, in the same region.
- [x] Copy `.env.example` to `.env` and fill in both URLs and `JWT_SECRET`.
- [x] Run `npm run migrate`, then `npm run dev`, and open `/health`.

## Added later
- `bullmq` in M4, and each new environment variable with the feature that uses it.
- Docker and CI are left out for now.

## Explain it back
- Why are the API and worker separate processes?
- Why does the app exit at startup when a variable is missing, and not on the first request that needs it?
- If the second of three migrations fails, what state is the database in? (Unchanged. They run in one transaction.)
