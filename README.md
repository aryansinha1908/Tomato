# Tomato Live

The backend of a food delivery app: it takes orders, finds a rider for each one, and lets the customer follow it live.

- **Try it in the browser:** https://tomato-backend-kohl.vercel.app/playground (click **Create the city**, then switch on **Autopilot**)
- **API docs:** https://tomato-backend-kohl.vercel.app/docs
- **Status:** https://tomato-backend-kohl.vercel.app/health

TypeScript, Express, PostgreSQL, Redis and BullMQ, running on free plans of Vercel, Neon and Upstash.

## Test logins

These work on the live site. The password is always `tomato-demo-login`.

| Role | Email |
| --- | --- |
| Customer | `demo.customer@example.com` |
| Restaurant (with a menu) | `demo.restaurant@example.com` |
| Rider | `demo.rider@example.com` |
| Admin | `demo.admin@example.com` |

- **In the API docs:** call `POST /api/auth/login`, copy the `token` from the answer, and paste it into **Authorize**.
- **In the test page:** the other roles are created for you. Use the admin login under **Operations** to see late orders and all riders.
- **In scripts:** `POST /api/eval/actors` creates as many test users as you like and returns their tokens.

On your own computer, `npm run demo-logins` creates the same accounts.

## Feature status

| Requirement | Status | Where to see it |
| --- | --- | --- |
| Auth and roles | Done | The logins above. Every error has the same format. |
| Order state machine, idempotent order creation | Done | `POST /api/orders`, `POST /api/orders/:id/status` |
| Rider locations, offline after 60 seconds | Done | `POST /api/riders/:id/location`. Admins see who is online in `GET /api/riders`. |
| Dispatch, safe when run in parallel | Done | `GET /api/riders/:id/offers` and `…/accept`, or Autopilot on the test page |
| Live tracking with an ETA | Done | `GET /api/orders/:id/track` ([server-sent events](#follow-an-order-live)) |
| Payments: signed webhook, processed once | Done | `POST /api/payments/webhook` |
| AI support, delay reasons for ops | Done | `POST /api/support/ask`. Admins see all late orders and why in `GET /api/ops/late-orders`. |
| Integration tests for dispatch races | Done | [`tests/dispatch/race.test.ts`](tests/dispatch/race.test.ts) |
| Simulator script | Done | `npm run simulate`, with its latest [result](#results) |
| Bonus: rate limiting | Done, live | The 11th support question in a burst gets a 429 ([limits](#rate-limits)) |
| Bonus: batching, surge-aware assignment | Not built | A rider can carry 2 orders, but they aren't picked to share a route. |

## Architecture

```mermaid
flowchart TB
  people["Customers, restaurants, riders, admins"]
  payments["Payment provider"]
  gemini["Gemini"]
  api["<b>API</b><br/>Vercel Functions, started on demand"]
  worker["<b>Worker</b><br/>one container, always running"]
  pg[("<b>Postgres decides</b><br/>orders, offers, payments, history")]
  redis[("<b>Redis suggests</b><br/>rider positions, live messages<br/><b>BullMQ schedules</b><br/>jobs")]

  people <-->|"requests in, live updates out"| api
  payments -->|"signed webhook"| api
  api <-->|"facts out, wording back"| gemini
  api <-->|"every change is a transaction"| pg
  api <-->|"positions, jobs, messages"| redis
  redis -->|"jobs, riders nearby"| worker
  worker <-->|"offers, and a check every second"| pg
```

**Postgres decides, Redis suggests, BullMQ schedules.** Redis can be out of date, and a job can get lost or run twice. Neither can give an order two riders, because only a Postgres transaction assigns one.

The details are in [`ARCHITECTURE.md`](ARCHITECTURE.md): the data model, dispatch step by step, what happens when a part fails, and why it is built this way.

## How an order moves

1. **Placed.** The customer sends an `Idempotency-Key`. A retry with the same key returns the same order.
2. **Accepted.** The payment provider calls a signed webhook, and the paid order goes to the restaurant.
3. **Ready.** The restaurant marks the food ready, which queues a job for the worker.
4. **Offered.** The worker asks Redis who is online nearby. In one transaction it makes the offer and reserves one of the rider's 2 slots. The rider has 30 seconds, then the next one is asked. The search starts at 3 km and grows to 8.
5. **Assigned.** The rider accepts, and the customer sees them move on the map with a new arrival time at every ping.
6. **Picked up, then delivered.** The slot is free again.

| What could go wrong | What prevents it |
| --- | --- |
| Two riders get the same order | The order row is locked, and the update needs `rider_id IS NULL`. Unique indexes allow one open and one accepted offer per order. |
| A rider gets too many orders | The slot is taken when the offer is sent, and a `CHECK` in the database refuses to go over capacity. |
| A rider accepts too late | The database clock decides, even if the job that closes the offer hasn't run yet. |
| A tap or a webhook arrives twice | The idempotency key and the payment event's id are unique in the database. |
| Redis or the worker crashes | Every second the worker looks in Postgres for waiting orders and overdue offers, and repairs what was lost. If there is no worker, the API does this when riders ask for offers. |
| A status update gets lost on its way to the customer | A Redis message only says "look". The stream reads the changes from the order's history in Postgres, and looks every 15 seconds anyway. |
| The AI makes something up | Code works out the status, the arrival time and the reason for a delay. Gemini only words them, and its text is checked against the facts. |

## Results

100 riders and 300 orders in 2 minutes, against the live site with everything switched on (2026-12-23):

```
Delivered               300 of 300 in 213 s
Double assignments      0
Riders over capacity    0
Duplicate orders        0
Late accepts refused    24 of 24
READY to first offer    median 622 ms, p95 1112 ms (riders ask once a second)
Tracking streams        30 of 30 complete and in order, delivery shown after median 131 ms
Unexpected answers      none (25,500 requests)
```

The tests go further: 300 orders at once, every job queued three times, every accept sent twice, and both workers killed mid-run. Then the same again, starting without any worker. Still 300 delivered and none assigned twice ([race test](tests/dispatch/race.test.ts)).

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

For the test page and the simulator, also set `EVAL_HOOKS_ENABLED=true` in `.env`. Then open http://localhost:3000/playground. One click registers a customer, 2 restaurants and 3 riders. Place an order and play every part yourself, or switch on Autopilot and watch. If payments are refused, copy your `WEBHOOK_SECRET` into Settings on the page.

## Check it

```bash
npm run typecheck
npm test
npm run simulate         # a busy city: 100 riders, 300 orders. Needs the API and worker running
```

The tests start their own temporary Postgres and Redis, and never touch yours. The first run downloads and builds Redis, which takes a minute or two and needs `gcc` and `make`. To use a Redis you already have, set `REDISMS_SYSTEM_BINARY` to the path of its `redis-server`.

## The API

Everything except registering, logging in and the webhook needs `Authorization: Bearer <token>`. All fields and errors are in the [API docs](https://tomato-backend-kohl.vercel.app/docs).

| Request | Who | |
| --- | --- | --- |
| `POST /api/auth/register`, `/login` | anyone | Get a token |
| `POST /api/orders` | customer | Place an order |
| `GET /api/orders/:id` | the order's people | One order |
| `GET /api/orders/:id/track` | the order's people | Follow it live |
| `POST /api/orders/:id/status` | depends on the move | Move it to the next status |
| `POST /api/payments/webhook` | payment provider | Signed payment events |
| `POST /api/riders/:id/location` | rider | Send a position, every 5 seconds |
| `GET /api/riders/:id/offers` | rider | Open offers |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | Accept one |
| `POST /api/support/ask` | customer | "Where is my order?", "Why is it late?" |
| `GET /api/ops/late-orders` | admin | Late orders, and why |

### Follow an order live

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

### Ask about an order

```bash
curl -X POST http://localhost:3000/api/support/ask -H "Authorization: Bearer <customer token>" \
  -H "Content-Type: application/json" -d '{"question":"Why is my order late?"}'
```

```json
{"answer":"Your order is late because the riders we asked did not answer in time. It should arrive in 12 minutes.",
 "order_id":"…","status":"PICKED_UP","eta_seconds":714,"delay_reason":"OFFERS_IGNORED","source":"ai"}
```

Without a `GEMINI_API_KEY`, or when Gemini is busy, a template gives the same facts and `source` is `template`.

### Rate limits

Too many requests get a 429 with a `Retry-After` header. Each customer can ask support 10 questions in a burst, then 10 a minute. Logins allow 30 tries a minute per account and address. Everything else has a limit far above normal use (300 requests a second per user), and the payment webhook has none. How it works: [`rate-limit.ts`](src/api/middleware/rate-limit.ts).

## Known limits

- **A rider who accepts and then disappears keeps the order.** An admin action to give it to someone else is the next thing to build.
- **Arrival times are rough.** They use the straight-line distance plus 30%, at 25 km/h. If a rider carries two orders, the other stop isn't counted.
- **Refunds aren't sent.** An order cancelled after payment shows `refund_due`, and someone has to pay it back.
- **The AI check knows a fixed list of English claims.** A false sentence worded in a way it doesn't know could get through. The `status` field would still be right.
- **Free plans run out.** The worker can run about 17 days a month. After that, the API finds riders itself, so an offer takes about 2 seconds longer. Gemini allows a limited number of questions a day. After that, answers come from the template.
- **The live site is in test mode.** The test page, the test logins (with an admin) and the webhook secret are public so that it can be judged. After that, the first two are turned off and the secret is changed.
- **At 10 times the traffic,** the free Redis and database quotas run out first, then one worker is too few. The dispatch code already works with several workers. After that, rider positions would be split by city.

## AI usage log

| When | Tool | What for |
| --- | --- | --- |
| 21 Dec | Claude chat | Refining the design. I drafted the first version, and verified the final one before any code was written. |
| 21 Dec | Claude Code | Project setup, configuration and migrations |
| 22 Dec | Claude Code | Writing the code and tests from that design, one requirement at a time, then the simulator, rate limiting and the test page. Checking the live site after each deployment. |
| 23 to 25 Dec | Claude Code | Fixes, one last full check on the live site, and these documents |

**My part:** I drafted the design and verified the final version, chose the hosting and the AI provider, had the code organised by topic, set the order of the work, set up Vercel, Neon and Upstash, and put it live. Along the way I learned how to implement and navigate new technologies and challenges, such as Redis, background jobs and race conditions.

**Problems found by testing, and fixed:**
- The first version of dispatch stopped looking for a rider after 15 minutes, so an order could wait forever. Now it keeps trying.
- On the live site, a question about an earlier order was answered with facts about the current one. Now the answer says which order it means.
- Riders from an earlier test city got the offers of a new one and never answered. Now every test city has its own place on the map.

Gemini is part of the product, where it words the support answers. It wasn't used to build it.

## Find your way around

```
src/api          the Express app, login check, error format, rate limits
src/worker       runs the dispatch jobs, and the check every second while there is work
src/modules      one folder per topic: orders, dispatch, payments, locations, tracking, support, …
src/infra        connections to Postgres and Redis
src/playground   the test page
migrations       the database schema
scripts          simulator, migrations, creating an admin, test payments
tests            one folder per topic, like src/modules
```

Start with [`dispatch.service.ts`](src/modules/dispatch/dispatch.service.ts), the heart of it, then [`transitions.ts`](src/modules/orders/transitions.ts), every allowed move of an order.

Imports end in `.js` even though the files are `.ts`. Node's module rules require it, and TypeScript understands it.
