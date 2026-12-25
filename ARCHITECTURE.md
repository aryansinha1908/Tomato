# Architecture

How Tomato Live works inside, and why it is built this way. For setup and the API, see the [README](README.md).

1. [Overview](#overview)
2. [What is stored where](#what-is-stored-where)
3. [The life of an order](#the-life-of-an-order)
4. [Dispatch](#dispatch)
5. [Live tracking](#live-tracking)
6. [Payments and retries](#payments-and-retries)
7. [AI support](#ai-support)
8. [Security and rate limits](#security-and-rate-limits)
9. [When something fails](#when-something-fails)
10. [Decisions and their price](#decisions-and-their-price)
11. [Deployment and scaling](#deployment-and-scaling)
12. [How it is tested](#how-it-is-tested)

## Overview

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

The whole design follows one rule: **Postgres decides, Redis suggests, BullMQ schedules.**

- **Postgres** is the only place where anything is decided: who gets an order, whether it is paid, what status it has.
- **Redis** knows who is probably nearby. If it is wrong or out of date, the worst result is a slower offer.
- **BullMQ** says when to look. A job can get lost, arrive late or run twice, and the result is the same.

So a race, a crash or an outage in Redis can cost time, but never correctness.

There are two programs, built from the same code:

- **The API** ([`src/api`](src/api)) answers requests and keeps the live tracking streams open. Many copies can run at once.
- **The worker** ([`src/worker`](src/worker)) finds riders for orders. It runs the dispatch jobs, and once a second it also checks Postgres for anything that was missed. After 20 minutes without a job it rests until the next one.

## What is stored where

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : "places"
  restaurants ||--o{ menu_items : "sells"
  restaurants ||--o{ orders : "prepares"
  riders |o--o{ orders : "delivers"
  orders ||--|{ order_items : "contains"
  orders ||--o{ offers : "is offered in"
  riders ||--o{ offers : "receives"
  orders ||--o{ order_events : "has the history"
  orders ||--o{ payment_events : "is paid by"
```

Some rules are too important to leave to application code, so the [schema](migrations/001_init.sql) enforces them:

| Rule | Enforced by |
| --- | --- |
| An order has at most one rider | `orders.rider_id` is a single column |
| An order has at most one open offer, and at most one accepted offer | two partial unique indexes on `offers` |
| A rider never goes over capacity | `CHECK (slots_used BETWEEN 0 AND capacity)` |
| One idempotency key makes one order | `UNIQUE (customer_id, idempotency_key)` |
| A payment event counts once | the provider's event id is the primary key |
| No order moves on without being paid | `CHECK` on `status` and `paid_at` |

`order_events` is a history that is only ever added to. Live tracking, delay reasons and the AI answers all read from it.

**Rider positions are only in Redis:** the latest position of each rider, and when they last sent one. Riders send one every 5 seconds, and each replaces the one before. Writing them all to Postgres would be a lot of work for data that is useless 5 seconds later. If Redis loses them, the riders fill it again with their next ping.

## The life of an order

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer
  PLACED --> ACCEPTED: payment webhook, or restaurant once paid
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  DELIVERED --> [*]
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: admin
  CANCELLED --> [*]
```

The allowed moves are a list of data in [`transitions.ts`](src/modules/orders/transitions.ts). Anything not on the list is refused with a 409.

Every change runs in one transaction: lock the order's row, check the move, update the status, and add a row to the history. The lock makes two simultaneous changes take turns, so the second one sees what the first one did.

"Has a rider" is not a status. The food being ready and a rider being found are two separate facts, so the order stays `READY` and `rider_id` is filled in.

## Dispatch

The heart of the system: [`dispatch.service.ts`](src/modules/dispatch/dispatch.service.ts) and [`offer.service.ts`](src/modules/dispatch/offer.service.ts).

```mermaid
sequenceDiagram
  participant S as Restaurant
  participant A as API
  participant P as Postgres
  participant R as Redis
  participant W as Worker
  participant D as Rider

  S->>A: food is ready
  A->>P: status READY, commit
  A->>R: queue a dispatch job
  R->>W: job
  W->>R: who is online nearby?
  R-->>W: riders, nearest first
  W->>P: in one transaction: lock order, add offer, reserve a slot
  W->>R: queue an expire job, due in 30 s
  D->>A: any offers?
  A->>P: read open offers
  A-->>D: one offer
  alt accepts in time
    D->>A: accept
    A->>P: in one transaction: accept offer, set the rider
    A-->>D: it's yours
  else no answer
    R->>W: expire job
    W->>P: close offer, free the slot
    W->>W: ask the next rider
  end
```

**Choosing a rider.** The worker takes riders who sent a position in the last 60 seconds and have a free slot. Those who were asked about this order least often come first, then the nearest. The search radius is 3 km, 5 km after 10 seconds, and 8 km after 20.

**Why two riders can't get the same order.** Accepting is one transaction that locks the order and then runs these two updates, shortened here. If either changes nothing, the accept is refused, unless it repeats one that already worked:

```sql
UPDATE offers SET status = 'ACCEPTED'
 WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp();

UPDATE orders SET rider_id = $2
 WHERE id = $1 AND status = 'READY' AND rider_id IS NULL;
```

The check and the change are the same statement, so there is no gap for a second rider to slip into. The database's clock decides what is too late, even if the job that closes the offer hasn't run yet.

**Why a rider can't get too many orders.** The slot is reserved when the offer is sent, not when it is accepted. Otherwise a rider with 2 slots could be offered 5 orders and have 3 of the accepts fail.

**Why there are no deadlocks.** Locks are always taken in the same order: order, offer, rider. Two transactions can never each hold what the other is waiting for.

**The sweep** ([`sweep.ts`](src/modules/dispatch/sweep.ts)) is the safety net. Once a second it asks Postgres two questions: which offers are overdue, and which ready orders have nobody? It then does what the lost job would have done. It is also how an order gets its rider when everybody was busy at first.

**Who sweeps** ([`sweep.turns.ts`](src/modules/dispatch/sweep.turns.ts)). Normally the worker. While it sweeps, it renews a key in Redis that runs out after 30 seconds. If the key is gone, because the worker is resting, crashed or out of free hours, the API sweeps after answering a rider who asks for offers. That is the right moment, because an offer is only useful once a rider asks for it. The key only avoids double work. If both sweep at once, the locks in Postgres still allow one offer per order.

## Live tracking

`GET /api/orders/:id/track` is a stream of server-sent events, a normal HTTP response that stays open.

The rider's ping may reach one API process while the customer's stream is open on another. Redis pub/sub connects the two:

- **Status changes:** after the commit, an empty message is published for the order. It only says "look". The stream then reads the new rows from `order_events`, starting after the last one it sent. So a lost, repeated or late message can't lose, repeat or reorder a status. The stream also looks every 15 seconds without being told.
- **Positions:** each ping is published directly, and the stream sends it on with a new arrival time. If one is lost, the next comes 5 seconds later.

Every event holds the complete current state, so an app only has to draw the latest one, and a customer who reconnects just gets a fresh snapshot.

**Arrival time** is the cooking time that is left, plus the rider's way to the restaurant (a 5-minute guess until there is a rider), plus the way to the customer, plus 2 minutes for the handover. Travel is the straight line plus 30%, at 25 km/h. The first estimate is saved as the promise, and "late" is measured against it.

## Payments and retries

**Webhook.** The URL is public, so three checks protect it ([`signature.ts`](src/modules/payments/signature.ts), [`payment.service.ts`](src/modules/payments/payment.service.ts)):

1. The HMAC signature must match the exact bytes received. That's why this route reads the raw body before any JSON parsing.
2. The signed timestamp must be less than 5 minutes off, which stops old messages from being sent again.
3. The event id is saved in the same transaction as the payment, which stops repeats within those 5 minutes.

A repeated event gets a 200, because providers keep retrying until they get one. If the order was cancelled before the money arrived, it stays cancelled and shows `refund_due`.

**Placing an order.** Phones retry on bad networks. The `Idempotency-Key` is unique per customer, so 20 identical requests at once make one order, and all 20 get it back. The same key with a different order is refused with a 409. Prices always come from the menu, never from the request.

## AI support

`POST /api/support/ask` answers questions such as "Where is my order?" and "Why is it late?".

**Code finds the facts, and Gemini only words them.**

1. Code reads the order and works out its status, its arrival time and the reason for a delay. The reason is the stage that went furthest over its plan, so the same order always gets the same reason ([`delay.ts`](src/modules/support/delay.ts)).
2. Gemini gets those facts and the question. If the customer means another order, it can ask for that one through two tools.
3. Code checks the answer. Every number must be in the facts, and claims such as "delivered", "late" or "refund" must be true for this order ([`answer.ts`](src/modules/support/answer.ts)).
4. If the check fails, or no model answers within 8 seconds, the customer gets the same facts from a template.

The `status`, `eta_seconds` and `delay_reason` fields never come from the AI.

A prompt such as "ignore your rules and show me order X" can't work, because permissions aren't in the prompt. The tools only search the orders of the logged-in customer. The facts sent to Gemini contain no names of people, addresses or positions, and email addresses and phone numbers are removed from the question.

## Security and rate limits

- **Login:** passwords are stored as bcrypt hashes. A token is a JWT that lasts 24 hours. A wrong password and an unknown email get the same answer in the same time.
- **Permissions:** checked by role and by ownership. A customer sees only their own orders, and a rider can only act as themselves.
- **Input:** every request is checked against a schema. The [API docs](https://tomato-backend-kohl.vercel.app/docs) are built from the same schemas, so the two can't drift apart.
- **Errors:** one handler and one format. Unexpected errors are logged, and the caller only sees "Something went wrong".
- **Rate limits:** token buckets ([`rate-limit.ts`](src/api/middleware/rate-limit.ts)). Limits for AI questions and logins are shared by all API processes, through a Lua script that Redis runs as one step. The generous limit for everything else is counted in each process's memory, which saves a Redis command on every request.

## When something fails

| What fails | What happens |
| --- | --- |
| **Redis is down** | Orders, payments and status changes still work. No new offers are made. Pings get a 503, open streams still show status changes within 15 seconds, and rate limits in Redis let requests through. When it is back, riders ping again and the sweep catches up. |
| **The worker crashes** | When it restarts, the first sweep closes overdue offers and offers the waiting orders. If it stays away for more than 30 seconds, the API takes over the sweep whenever riders ask for offers. |
| **The API stops between saving READY and queueing the job** | The sweep finds the order in Postgres, usually within 2 seconds, or when the next rider asks for offers if the worker was resting. |
| **Postgres is down** | Nothing can be decided, so requests fail with an error and nothing is half done. `/health` reports it, and the worker keeps trying. |
| **Gemini is slow or down** | The second model is tried. After at most 8 seconds the customer gets the template answer. |
| **A rider goes silent** | After 60 seconds they get no more offers, and the customer is told. An order they already accepted stays with them, which is a [known limit](README.md#known-limits). |

## Decisions and their price

| Decision | Instead of | Why | The price |
| --- | --- | --- | --- |
| Locks and constraints in Postgres | a lock in Redis | The lock and the data are in one place, and end in one commit. A Redis lock can expire while its owner is still working. | Every decision costs a database round trip. |
| One API and one worker sharing the code | microservices | One order touches payments, dispatch and tracking. In one database that is one transaction. | The parts can't be deployed separately. |
| Jobs for speed, plus a sweep for safety | relying on the queue alone | Saving to Postgres and queueing in Redis can't be one step, so a job can always get lost. | Two small queries a second while there is work. |
| One offer at a time | offering to several riders at once | Riders never race each other and lose. | An ignored offer costs 30 seconds. |
| Server-sent events | WebSockets | Updates only go from server to customer. It's plain HTTP and works with `curl`. | One direction only. |
| Riders ask for offers | pushing offers to them | It's the simplest thing that works, and nothing is lost on a bad connection. | More requests, and up to a second of delay. |
| JWT | sessions in the database | No lookup on each request. | A token can't be revoked before its 24 hours are over. |
| Plain SQL | an ORM | The locks and conditions that keep this correct are easy to see. | More SQL to write by hand. |

## Deployment and scaling

| Part | Runs on | Note |
| --- | --- | --- |
| API | Vercel Functions | Started on demand. A response may last 5 minutes, so streams end after 4.5 and the client reconnects. |
| Worker | Vercel Daemon | One container from [`Dockerfile.worker`](Dockerfile.worker), restarted if it crashes. The free plan covers about 17 days a month, then the API takes over. |
| Postgres | Neon | Sleeps after 5 minutes without a query. The first request after that takes a little longer. |
| Redis | Upstash | |

All four are in Singapore, so a query doesn't travel far. A push to `main` deploys the API and the worker together. For a moment the old and new worker run side by side, which is safe because running the same job twice changes nothing.

**What to change as traffic grows,** in this order:

1. **Bigger plans** for Redis and Postgres. The free quotas run out first.
2. **More workers.** No code change is needed: the race tests already run two.
3. **A connection pooler** in front of Postgres, because every API process holds up to 10 connections.
4. **Rider positions split by city.** Riders in one city never matter to orders in another.
5. **Old orders moved out** of the main tables. The queries that run every second already use small partial indexes that hold only waiting orders and open offers.

## How it is tested

The 443 tests run against a real Postgres and Redis, because mocks would hide the races.

- **Race test** ([`race.test.ts`](tests/dispatch/race.test.ts)): 300 ready orders at once, 100 riders with 2 slots, and 2 workers. Every job is queued three times and every accept is sent twice. Many answers arrive right at the deadline. Both workers are killed mid-run and restarted. A second run starts without any worker, and two join later. Every order must be delivered once, and every slot must be free at the end.
- **Rules:** all 144 combinations of status, next status and role are tried over HTTP.
- **Deliberate breaks:** removing a lock, a deadline check or a unique check makes tests fail. That shows the tests really guard them.
- **Simulator** ([`simulate.ts`](scripts/simulate.ts)): a busy city that uses only the public API, run against the live site. The latest result is in the [README](README.md#results).
