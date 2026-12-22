# Tomato Live

Backend for order dispatch and live rider tracking. Work in progress: everything except AI support (M7) and rate limiting is built.

- **Live:** https://tomato-backend-kohl.vercel.app/health
- **API docs:** https://tomato-backend-kohl.vercel.app/docs

The design and build plan are in [`docs/development`](docs/development/README.md).

## Run it locally

You need Node 24, a Postgres database and a Redis database. The free tiers of Neon and Upstash work.

```bash
nvm use
npm install
cp .env.example .env     # then fill in DATABASE_URL, REDIS_URL and JWT_SECRET
npm run migrate          # creates the tables
npm run dev              # API, at http://localhost:3000/health
npm run dev:worker       # worker: finds riders for orders. Run it in a second terminal
```

## Follow an order live

`GET /api/orders/:id/track` is a stream of server-sent events that stays open:

```bash
curl -N -H "Authorization: Bearer <token>" http://localhost:3000/api/orders/<order id>/track
```

```
event: location
data: {"type":"location","order_id":"…","status":"PICKED_UP","rider_id":"…","rider_online":true,
       "location":{"lat":12.9716,"lng":77.5946,"at":"…"},"eta_seconds":412,"eta_at":"…"}
```

| Event | Sent when |
| --- | --- |
| `snapshot` | the stream opens |
| `status` | the order's status changes |
| `assigned` | a rider accepts |
| `location` | the rider pings |
| `eta` | the estimate slips by a minute without other news |
| `rider_offline` | the rider has been silent for 60 seconds |

Every event has the same fields, with the whole current state. The stream ends when the order is delivered or cancelled, and otherwise after 4.5 minutes. Connect again to continue.

## Check it

```bash
npm run typecheck
npm test
npm run simulate         # a busy city: 100 riders, 300 orders. Needs the API and worker running
```

The tests start their own temporary Postgres and Redis, and never touch yours. The first run downloads and builds Redis, which takes a minute or two and needs `gcc` and `make`. To use a Redis you already have, set `REDISMS_SYSTEM_BINARY` to the path of its `redis-server`.

Imports end in `.js` even though the files are `.ts`. Node's module rules require it, and TypeScript understands it.
