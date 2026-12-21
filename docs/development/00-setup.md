# Setup

**Goal:** an app that starts, checks its settings, creates its tables and reports its health.

## Understand first
- **Two processes, one codebase.** `src/api.ts` answers HTTP. `src/worker.ts` runs background jobs. A slow job can't slow down requests.
- **Environment variables.** Settings and secrets live outside the code. The app refuses to start if one is missing.
- **Connection pool.** Opening a database connection is slow, so we keep a few open and share them.
- **Migrations.** Numbered SQL files, applied once each, so every database has the same tables.

## Done
- [x] TypeScript, Express, Zod, `pg`, `ioredis` and Vitest on Node 24.
- [x] `src/config.ts`: checks environment variables. Error messages never print their values.
- [x] `src/db.ts`, `src/redis.ts`: the shared connections.
- [x] `GET /health`: 200 if Postgres and Redis answer, otherwise 503 naming the one that's down.
- [x] `src/worker.ts`: connects, but has no jobs until M4.
- [x] `src/shutdown.ts`: finishes current work on SIGTERM, then exits.
- [x] `scripts/migrate.ts` and `migrations/001_init.sql` (a copy of `reference/schema.sql`).

## Left for you
- [ ] Create a free Neon database and a free Upstash Redis, in the same region.
- [ ] Copy `.env.example` to `.env` and fill in both URLs.
- [ ] Run `npm run migrate`, then `npm run dev`, and open `/health`.

## Added later
- `jsonwebtoken` in M1, `bullmq` in M4, and each new environment variable with the feature that uses it.
- Docker and CI are left out for now.

## Explain it back
- Why are the API and worker separate processes?
- Why does the app exit at startup when a variable is missing, and not on the first request that needs it?
- If the second of three migrations fails, what state is the database in? (Unchanged. They run in one transaction.)
