# Tomato Live

Backend for order dispatch and live rider tracking.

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

## Try it in the browser

Open http://localhost:3000/playground (with `EVAL_HOOKS_ENABLED=true`). It's a rough page for testing: one click registers a customer, 2 restaurants and 3 riders. Then you place an order and play every part yourself, or switch on Autopilot and watch. It uses only the public API and shows every request it makes.

If payments are refused, copy your `WEBHOOK_SECRET` into Settings on the page.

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

## Ask about an order

```bash
curl -X POST http://localhost:3000/api/support/ask -H "Authorization: Bearer <customer token>" \
  -H "Content-Type: application/json" -d '{"question":"Why is my order late?"}'
```

```json
{"answer":"Your order is late because the riders we asked did not answer in time. It should arrive in 12 minutes.",
 "order_id":"…","status":"PICKED_UP","eta_seconds":714,"delay_reason":"OFFERS_IGNORED","source":"ai"}
```

Code works out the facts, Gemini only words them, and code checks the wording before it is sent. Without a `GEMINI_API_KEY`, or when Gemini is busy, a template gives the same facts.

## Rate limits

Too many requests get a 429 with a `Retry-After` header. Each customer can ask support 10 questions in a burst, then 10 a minute. Logins allow 30 tries a minute per account and address. Everything else has a limit far above normal use (300 requests a second per user), and the payment webhook has none. How it works: [rate limiting](docs/development/bonus-rate-limiting.md).

## Simulator results

100 riders and 300 orders in 2 minutes, against the live site on Vercel's free plan (2026-12-22):

```
Delivered               300 of 300 in 189 s
Double assignments      0
Riders over capacity    0
Duplicate orders        0
Late accepts refused    17 of 17
READY to first offer    median 656 ms, p95 1134 ms (riders ask once a second)
Tracking streams        30 of 30 complete and in order, delivery shown after median 128 ms
Unexpected answers      none (22,000 requests)
```

## Check it

```bash
npm run typecheck
npm test
npm run simulate         # a busy city: 100 riders, 300 orders. Needs the API and worker running
```

The tests start their own temporary Postgres and Redis, and never touch yours. The first run downloads and builds Redis, which takes a minute or two and needs `gcc` and `make`. To use a Redis you already have, set `REDISMS_SYSTEM_BINARY` to the path of its `redis-server`.

Imports end in `.js` even though the files are `.ts`. Node's module rules require it, and TypeScript understands it.
