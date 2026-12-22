# Tomato Live

Backend for order dispatch and live rider tracking. Work in progress: setup, accounts (M1) and orders (M2) are built. API docs are at `/docs`.

The design and build plan are in [`docs/development`](docs/development/README.md).

## Run it locally

You need Node 24, a Postgres database and a Redis database. The free tiers of Neon and Upstash work.

```bash
nvm use
npm install
cp .env.example .env     # then fill in DATABASE_URL, REDIS_URL and JWT_SECRET
npm run migrate          # creates the tables
npm run dev              # API, at http://localhost:3000/health
npm run dev:worker       # worker, in a second terminal
```

## Check it

```bash
npm run typecheck
npm test
```

Imports end in `.js` even though the files are `.ts`. Node's module rules require it, and TypeScript understands it.
