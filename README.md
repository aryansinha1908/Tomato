# Tomato Live

The backend of a food delivery app: it takes orders, finds a rider for each one, and lets the customer follow it live.

- **Try it in the browser:** https://tomato-backend-kohl.vercel.app/playground (click **Create the city**, then switch on **Autopilot**: it orders, pays, cooks and delivers while you watch)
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

These accounts are shared, so nobody can delete them, log everyone out, or change their password, restaurant or dishes. What visitors leave behind is cleaned up when the next one logs in: orders their rider never delivered, and extra dishes. Register your own account to try the rest. **The live site is a public test server:** everyone can log in as the demo admin and see names and orders (but no exact addresses, notes or emails), so type nothing private. What else is different there is under [Test mode](#test-mode).

## Feature status

| Requirement | Status | Where to see it |
| --- | --- | --- |
| Auth and roles | Done | The logins above. Every error has the same format. |
| Order state machine, idempotent order creation | Done | `POST /api/orders`, `POST /api/orders/:id/status` |
| Rider locations, offline after 60 seconds | Done | `POST /api/riders/:id/location`. Admins see who is online, and where, in `GET /api/riders`. |
| Dispatch, safe when run in parallel | Done | `GET /api/riders/:id/offers` and `…/accept`, or Autopilot on the test page |
| Live tracking with an ETA | Done | `GET /api/orders/:id/track` ([server-sent events](#follow-an-order-live)) |
| Payments: signed webhook, processed once | Done | `POST /api/payments/webhook` |
| AI support, delay reasons for ops | Done | `POST /api/support/ask`. Admins see late orders and why in `GET /api/ops/late-orders`. |
| Integration tests for dispatch races | Done | [`tests/dispatch/race.test.ts`](tests/dispatch/race.test.ts) |
| Simulator script | Done | `npm run simulate`, with its latest [result](#results) |
| Bonus: rate limiting | Done, live | The 11th support question in a burst gets a 429 ([limits](#rate-limits)) |
| Beyond the brief: what running it takes | Done | Riders can decline, go offline or give an order back. Customers can report a problem and read the reply. Admins approve and block accounts, reassign orders, record refunds, see the numbers of the last 24 hours, and get [a list of what needs a person](#when-something-needs-a-person). |
| Bonus: batching, surge-aware assignment | Not built | A rider can carry 2 orders, but they aren't picked to share a route. |

## Architecture

```mermaid
flowchart TB
  people["Customers, restaurants, riders, admins"]
  payments["Payment provider"]
  gemini["Gemini"]
  api["<b>API</b><br/>Vercel Functions, started on demand"]
  worker["<b>Worker</b><br/>one container, rests when every order is over"]
  pg[("<b>Postgres decides</b><br/>orders, offers, payments, history")]
  redis[("<b>Redis suggests</b><br/>rider positions, live messages<br/><b>BullMQ schedules</b><br/>jobs")]

  people <-->|"requests in, live updates out"| api
  payments -->|"signed webhook"| api
  api <-->|"true sentences out, a choice back"| gemini
  api <-->|"every change is a transaction"| pg
  api <-->|"positions, jobs, messages"| redis
  redis -->|"jobs, riders nearby"| worker
  worker <-->|"offers, and a check every second while orders are open"| pg
```

**Postgres decides, Redis suggests, BullMQ schedules.** Redis can be out of date, and a job can get lost or run twice. Neither can give an order two riders, because only a Postgres transaction assigns one. Redis does decide who is asked first, because only it knows who is nearby. So a new rider needs an admin's approval before they appear on the map, and positions that nobody could have reached at 150 km/h are refused.

The details are in [`ARCHITECTURE.md`](ARCHITECTURE.md): the data model, dispatch step by step, what happens when a part fails, and why it is built this way.

## How an order moves

1. **Placed.** The customer sends an `Idempotency-Key`. A retry with the same key returns the same order.
2. **Accepted.** The payment provider calls a signed webhook, and the paid order goes to the restaurant. The customer gets a promised time, rounded up to 5 minutes.
3. **Ready.** The restaurant marks the food ready, which queues a job for the worker.
4. **Offered.** The worker asks Redis who is online nearby. In one transaction it makes the offer and reserves one of the rider's 2 slots. The rider sees the restaurant, the distance and the area of the customer, and can accept or decline. After 30 seconds the next one is asked. The search starts at 3 km and grows to 8.
5. **Assigned.** The rider accepts and gets the exact address, and the customer sees them move on the map with a new arrival time at every ping.
6. **Picked up, then delivered.** The slot is free again.

| What could go wrong | What prevents it |
| --- | --- |
| Two riders get the same order | The order row is locked, and the update needs `rider_id IS NULL`. Unique indexes allow one open and one accepted offer per order. |
| A rider gets too many orders | The slot is taken when the offer is sent, and a `CHECK` in the database refuses to go over capacity. |
| A rider accepts too late | The database clock decides, even if the job that closes the offer hasn't run yet. |
| A tap or a webhook arrives twice | The idempotency key and the payment event's id are unique in the database. |
| Redis or the worker crashes | Every second the worker looks in Postgres for waiting orders and overdue offers, and repairs what was lost. If there is no worker, the API does this with every request it gets, and Vercel calls it once an hour. |
| A status update gets lost on its way to the customer | A Redis message only says "look". The stream reads the changes from the order's history in Postgres, and looks every 15 seconds anyway. |
| The AI makes something up | It can't: it never writes the answer. Code writes every sentence from what the database says, and Gemini only chooses which of them answer the question. |
| An order goes nowhere | Unpaid for an hour, not cooked for 3 hours (or an hour past the promise, if the kitchen planned that long) or without a rider for 2, it is cancelled, and what was paid is marked as owed. Half an hour over its promise, it is on the admins' list. |
| A rider disappears with the food | An admin takes the order off them. It goes back to the restaurant, which cooks it again, and the customer sees that. |

## Results

100 riders and 300 orders in 2 minutes, in test mode, with the database, the API and one worker on my laptop (2026-12-26):

```
Delivered               300 of 300 in 193 s
Double assignments      0
Riders over capacity    0
Duplicate orders        0
Ended wrongly           0
Offers ignored          42
Late accepts refused    22 of 22
READY to first offer    median 527 ms, p95 963 ms (riders ask once a second)
Tracking streams        30 of 30 complete and in order, delivery shown after median 5 ms
Unexpected answers      none (25,600 requests)
```

An earlier version did the same on the live site on 23 December: 300 of 300 in 213 s, nothing assigned twice, and the first offer after a median of 622 ms.

**What this shows, and what it doesn't.** It shows that nothing is lost, doubled or assigned twice while hundreds of things happen at once. It says nothing about real delivery times: the simulated riders drive at 720 km/h, and the food is ready within 7 seconds, so that a whole evening fits into 4 minutes.

The tests go further: 300 orders at once, every job queued three times, every accept sent twice, and both workers killed mid-run. Then the same again, starting without any worker. Still 300 delivered and none assigned twice ([race test](tests/dispatch/race.test.ts)).

## Run it locally

You need Node 24, a Postgres database and a Redis database. The free tiers of Neon and Upstash work.

```bash
nvm use
npm install
cp .env.example .env     # then fill in DATABASE_URL, REDIS_URL, JWT_SECRET and WEBHOOK_SECRET
npm run migrate          # creates the tables. Also run it after every update, before starting the new code
npm run dev              # API, at http://localhost:3000/health
npm run dev:worker       # worker: finds riders for orders. Run it in a second terminal
```

For the test page and the simulator, also set `EVAL_HOOKS_ENABLED=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test` in `.env`. Then open http://localhost:3000/playground. One click registers a customer, 2 restaurants and 3 riders. Place an order and play every part yourself, or switch on Autopilot, which plays all of them for up to 10 orders.

### Test mode

`EVAL_HOOKS_ENABLED=true` turns on what judges and the simulator need. It is meant for testing only, so the server prints a warning when it starts.

| | Test mode, as on the live site | Normal |
| --- | --- | --- |
| New riders and restaurants | may start at once | wait until an admin approves them. A restaurant that changes its name or place waits again |
| `/api/eval/actors`, `/playground` | on | don't exist |
| Restaurants without a menu | the order brings its own dishes and prices | every dish must be on the menu |
| Unknown fields in an order | ignored, and listed in the answer | refused |
| Passwords such as `Test@1234` | accepted, only the few most common ones aren't | refused |
| A rider who jumps across the city | allowed, because simulated riders are fast | refused |
| Webhook secret | may be the public test value | the server refuses to start with it |
| Limits per user | high enough for one customer to place 300 orders, with others per address | those [below](#rate-limits) |
| Test users who do nothing for a day | are deleted | – |

**To go from testing to real use:** set a new `WEBHOOK_SECRET` (`openssl rand -hex 32`) and `EVAL_HOOKS_ENABLED=false`. Every account made in test mode stops working at once. (Accounts from before 26 December only count as test accounts if their email ends in `@example.com`.) `npm run clean-test-data` counts them and their orders, and with `-- --delete` removes them. Then make your own admin with `npm run create-admin`.

## Check it

```bash
npm run typecheck
npm test
npm run simulate         # a busy city: 100 riders, 300 orders. Needs the API and worker running
```

GitHub runs the type check and the tests on every push ([`ci.yml`](.github/workflows/ci.yml)). The tests start their own temporary Postgres and Redis, and never touch yours. The first run downloads and builds Redis, which takes a minute or two and needs `gcc` and `make`. To use a Redis you already have, set `REDISMS_SYSTEM_BINARY` to the path of its `redis-server`.

## The API

Everything except registering, logging in and the webhook needs `Authorization: Bearer <token>`. These are the main ones. All of them, with every field and error code, are in the [API docs](https://tomato-backend-kohl.vercel.app/docs). Amounts are in whole rupees.

| Request | Who | |
| --- | --- | --- |
| `POST /api/auth/register`, `/login` | anyone | Get a token. Also `/logout` (this device, or all), `/password`, and `DELETE /api/auth/me` |
| `GET /api/restaurants` | anyone with a login | Search by name, or the nearest first |
| `PATCH /api/restaurants/:id`, `…/menu/:dishId` | restaurant | Take a break, sell out, change a price |
| `POST /api/orders` | customer | Place an order. `notes` are for the kitchen, `address` (flat, gate code) only for the rider |
| `GET /api/orders/:id` | the order's people | One order |
| `GET /api/orders/:id/track` | the order's people | Follow it live |
| `POST /api/orders/:id/status` | depends on the move | Move it to the next status |
| `POST /api/orders/:id/unassign` | its rider, admin | Give it back, and look for another rider |
| `POST /api/orders/:id/report`, `GET …/reports` | its customer | Say that something is wrong, and read the reply |
| `POST /api/payments/webhook` | payment provider | Signed payment events |
| `POST /api/riders/:id/location` | rider | Send a position, every 5 seconds |
| `GET /api/riders/:id/offers` | rider | Open offers |
| `POST /api/riders/:id/offers/:offerId/accept`, `/decline` | rider | Accept or decline one |
| `POST /api/riders/:id/offline` | rider | Go home |
| `POST /api/support/ask` | customer | "Where is my order?", "Why is it late?" |
| `GET /api/ops/late-orders` | admin | Late orders, and why |
| `GET /api/ops/problems` | admin | What needs a person |
| `GET /api/ops/users`, `POST …/:id/status`, `GET …/:id/history` | admin | Find, approve and block accounts, and see who did |
| `POST /api/ops/orders/:id/refund` | admin | Record money that was sent back. `DELETE …/refund/:refundId` corrects a mistake |
| `GET /api/ops/stats` | admin | The last 24 hours: orders, late ones, how long riders and deliveries took |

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
| `status` | the order's status changes, or it loses its rider: `READY` again without a `rider_id`, or `ACCEPTED` if the food is gone too |
| `assigned` | a rider accepts |
| `location` | the rider pings |
| `eta` | the estimate slips by a minute without other news, or the rider's position gets hidden |
| `rider_offline` | the rider has been silent for 60 seconds |

Every event has the same fields, with the whole current state. The stream ends when the order is delivered or cancelled, and otherwise after 4.5 minutes. Connect again to continue.

A browser's `EventSource` can't send a token. For that, `POST /api/orders/:id/track/ticket` returns a ticket that is good for this one order, to use as `/track?ticket=…`.

`location` is `null` while the rider is near the home of another customer they carry food for, and the arrival time doesn't follow them there. Restaurants see the rider only on the way to them, and get the time until the rider arrives, not the customer's.

### Ask about an order

```bash
curl -X POST http://localhost:3000/api/support/ask -H "Authorization: Bearer <customer token>" \
  -H "Content-Type: application/json" -d '{"question":"Why is my order late?","order_id":"<order id>"}'
```

```json
{"answer":"The rider has picked up the food and is on the way to you. It should arrive in about 12 minutes. That is 22 minutes later than promised. The riders we asked did not answer in time.",
 "order_id":"…","status":"PICKED_UP","eta_seconds":714,"delay_reason":"OFFERS_IGNORED","source":"ai"}
```

Every sentence is written by our code from what the database says. That is what people told it: "delivered" means that the rider said so, so that answer always adds how to report a problem. Gemini understands the question, in any language, and only chooses the sentences that answer it. Without an `order_id` the answer is about the current order, and says so. Without a `GEMINI_API_KEY`, when Gemini is busy, or with `"ai": false` in the request, a few keywords choose instead and `source` is `template`. The answers themselves are in English.

### Rate limits

Too many requests get a 429 with a `Retry-After` header. The first number may come at once, the second is what is added again every minute.

| | Normal | Test mode |
| --- | --- | --- |
| Support questions, per customer | 10, then 10 a minute | the same |
| Questions that may use the AI, per address. More get the standard answers | 500, then 5 a minute | 100, then 1 in 10 minutes |
| Registering and logging in, per address | 1,000, then 600 a minute | the same |
| Password tries, per account and address | 30, then 30 a minute | the same |
| Password tries, per account from anywhere. After that, each address still has 3 | 200, then 60 a minute | the same |
| Test users created, per address | – | 12,000, then 200 a minute |
| New orders, per customer | 20, then 10 a minute | 2,000, then 600 a minute |
| New orders, per address | – | 5,000, then 600 a minute |
| Reports, per customer | 5, then 1 a minute | 30, then 30 a minute |
| Positions, per rider | 60, then 60 a minute | 600, then 300 a minute |
| Positions, per address | – | 30,000, then 12,000 a minute |
| Payment events, per address | 5,000, then 1,200 a minute | the same |
| Everything with a login, per user | 600, then 1,200 a minute | 5,000, then 18,000 a minute |

If Redis is down, each process counts by itself. The limits for orders, reports, positions, payments and "everything" are always counted per process, so with several of them the real limit is higher. Without a limit: `/health` and `/docs`, which cost next to nothing. A payment provider that hits the limit gets a 429 and sends the event again. How it works: [`rate-limit.ts`](src/api/middleware/rate-limit.ts).

### When something needs a person

`GET /api/ops/problems` lists what the system can't solve by itself: money that has to go back, payments that were refused, came twice or are disputed, orders without a rider for 15 minutes or half an hour over their promise, "delivered" from far away, riders who give back too many orders, food left with a blocked rider, and what customers report. Each new one is also written to the log and sent to `ALERT_WEBHOOK_URL`, for example a Slack channel (at most 20 in 10 minutes). `/health` says `"dispatch": "stalled"` if an order needs attention and nobody is sweeping.

## Privacy

- **Addresses:** a rider sees the exact one only from accepting until the delivery, and one who takes and gives back 5 orders in a day gets no more. The restaurant sees the area (about 1 km), and neither the promised time nor the arrival time, because both would tell the distance. The flat and the gate code have their own field, `address`, which the restaurant never sees. 30 days after an order, only the area is kept, and the promise and what people wrote about it are deleted.
- **AI:** Gemini gets sentences about the customer's order: dishes, the restaurant's name, times and prices. We add no names of people, addresses or positions. It also gets the question as the customer wrote it. Email addresses and phone numbers are removed, but a name or an illness in it goes to Google, who may use it on the free plan. The API docs and the test page say so, and `"ai": false` keeps a question away from it.
- **Deleting an account** (`DELETE /api/auth/me`) needs the password, and removes the name, email, notes and addresses. Finished orders stay for the books, with only the area.

## Known limits

What the brief decides:
- **A customer can't cancel after paying,** only the restaurant or an admin can. That is the brief's table of moves.
- **The food waits for the rider.** The brief starts looking for one when it is ready, not while it cooks.
- **A restaurant never agrees to an order.** Paying makes it `ACCEPTED`, as the brief says. A kitchen that can't cook it cancels it, or stops taking orders before.

What isn't built:
- **No money moves here.** The brief has a payment webhook but no payment provider. An order that was paid and cancelled shows `refund_owed`. Someone sends the money, and an admin records it.
- **Nobody gets a push message, SMS or email.** Apps have to ask or keep the live stream open. That also means that emails aren't confirmed, and a forgotten password can't be reset.
- **One account is one role,** so a restaurant's staff share a login.
- **Arrival times are rough.** They use the straight line plus 30%, at 25 km/h, and one cooking time per restaurant, for a coffee as for a feast. If a rider carries two orders, the other stop isn't counted.
- **Kitchens and riders have to ask** for new orders and offers. Only a single order can be followed live.
- **The rider is visible from accepting on.** One who accepts at home shows where that is.
- **Positions carry no time of their own.** If two overtake each other on a bad connection, the older one is shown until the next, 5 seconds later.
- **A payment is an amount and an id.** There are no methods, receipts, taxes, delivery fees, tips or payouts.
- **The API has no version in its URLs.** Changes only add things.
- **"Delivered" isn't proven.** If the rider is far from the door, admins are told. A code or a photo would be better.

What it costs to run it for free:
- **100 riders at work use up a month of free quota in 1 hour and 44 minutes.** Every position is 4 Redis commands every 5 seconds, so 288,000 an hour, and Upstash gives 500,000 a month. Vercel's million requests last a little longer. It's enough for judging and for demos. Real use needs paid plans.
- **On the live site, one determined visitor can still use that up,** because test mode is open to everyone. The limits per address slow them down, and unused test users disappear after a day.
- **The worker can run about 17 days a month,** resting or not. So in January 2027 it stops around the 18th and comes back in February. From then on the API does its work with every request it gets, and an offer takes about 2 seconds longer. If nobody visits, an hourly call from Vercel ends old orders and sounds the alarm.
- **Gemini allows a limited number of questions a day.** After that, the template answers.
- **Logs are kept for an hour** by Vercel's free plan. What matters is in the database: the history of every order and account, and the list of problems.
- **A push goes live without waiting for the tests.** GitHub runs them on every push, but only a setting at Vercel ([Deployment Checks](https://vercel.com/docs/deployment-checks)) can make the live site wait for them. Database changes are run by hand before the push.

After that, in this order: more workers, a connection pooler, and rider positions split by city. The details are in [`ARCHITECTURE.md`](ARCHITECTURE.md#deployment-and-scaling).

## AI usage log

| When | Tool | What for |
| --- | --- | --- |
| 21 Dec | Claude chat | Refining the design. I drafted the first version, and verified the final one before any code was written. |
| 21 Dec | Claude Code | Project setup, configuration and migrations |
| 22 Dec | Claude Code | Writing the code and tests from that design, one requirement at a time, then the simulator, rate limiting and the test page. Checking the live site after each deployment. |
| 23 to 25 Dec | Claude Code | Fixes, one last full check on the live site, and these documents |
| 26 Dec | Claude Code | Two critical audits of the whole project, each in a session of its own, and fixing what they found in another |

**My part:** I drafted the design and verified the final version, chose the hosting and the AI provider, had the code organised by topic, set the order of the work, set up Vercel, Neon and Upstash, and put it live. Along the way I learned how to implement and navigate new technologies and challenges, such as Redis, background jobs and race conditions.

**Problems found by testing, and fixed:**
- The first version of dispatch stopped looking for a rider after 15 minutes, so an order could wait forever. Now it keeps trying.
- On the live site, a question about an earlier order was answered with facts about the current one. Now the answer says which order it means.
- Riders from an earlier test city got the offers of a new one and never answered. Now every test city has its own place on the map.
- The audit made ten false AI answers, and all ten got through the check on Gemini's text. Now Gemini doesn't write text any more.
- One broken order could stop the sweep for all others. Now each one is handled by itself.
- After pickup, only the rider could end an order, so it stayed open forever if they disappeared. Now an admin can take it off them, and the restaurant cooks it again.
- The restaurant saw only the area of a customer, but could work out the door from the promised time. Now it doesn't get that time.
- 1,000 riders whom nobody had approved could stand in front of the real ones. Now only approved riders are on the map.
- The worker went to rest while a rider was still on the way. Now it stays awake until every order is over.

Gemini is part of the product, where it chooses the support answers. It wasn't used to build it.

## Find your way around

```
src/api          the Express app, login check, error format, rate limits
src/worker       runs the dispatch jobs, and the check every second while an order is open
src/modules      one folder per topic: orders, dispatch, payments, locations, tracking, support, ops, …
src/infra        connections to Postgres and Redis
src/playground   the test page
migrations       the database schema
scripts          simulator, migrations, creating an admin, test payments, removing test data
tests            one folder per topic, like src/modules
```

Start with [`dispatch.service.ts`](src/modules/dispatch/dispatch.service.ts), the heart of it, then [`transitions.ts`](src/modules/orders/transitions.ts), every allowed move of an order.

Imports end in `.js` even though the files are `.ts`. Node's module rules require it, and TypeScript understands it.
