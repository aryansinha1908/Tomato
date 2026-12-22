# Tomato Live: development plan

One file per requirement. Each has the same parts: **Goal**, **Understand first**, **Steps**, **Done when**, **Explain it back**.
Don't start a file's steps until you can answer its "Explain it back" questions in your own words.

## The rule behind the design

**Postgres decides, Redis suggests, BullMQ schedules.**
Redis can be out of date and a job can run twice. Neither can give an order two riders, because only a Postgres transaction assigns one.

```
  Customer     Restaurant     Rider     Payment provider
     |             |            |              |
     +-------------+-----+------+--------------+
                         | HTTP in, live updates out (SSE)
                         v
             +------------------------+
             |      API process       |
             +------------------------+
                 |                |
                 v                v
          +------------+    +-----------+
          | PostgreSQL |    |   Redis   |
          |  decides   |    | positions |
          |            |    | job queue |
          |            |    | pub/sub   |
          +------------+    +-----------+
                 ^                ^
                 |                |
             +------------------------+
             |     Worker process     |
             | dispatch, expire, sweep|
             +------------------------+
```

## Build order

1. [Setup](00-setup.md)
2. [M1 Auth and roles](M1-auth-and-roles.md), including the eval hooks
3. [M2 Orders and state machine](M2-order-state-machine.md)
4. [M6 Payment webhook](M6-payment-webhook.md) (before dispatch, because an order must be paid to reach READY)
5. [M3 Rider locations](M3-rider-locations.md)
6. [M4 Dispatch](M4-dispatch.md) with [G1 Race tests](G1-race-tests.md)
7. [Deployment](deployment.md), then [G2 Simulator](G2-simulator.md) against the live URL
8. [M5 Live tracking and ETA](M5-live-tracking.md)
9. [M7 AI support](M7-ai-support.md)
10. [Bonus: rate limiting](bonus-rate-limiting.md)

## Reference files

- [`reference/schema.sql`](reference/schema.sql): the database schema.
- [`reference/dispatch.js`](reference/dispatch.js): the dispatch core. Read it alongside M4.

Tested together on Postgres 16, Redis 7 and BullMQ 6, with a 300 ms offer window, 100 riders of capacity 2, 300 orders at once, every job queued three times, and duplicate accepts around the deadline: 300 delivered, 0 double assignments, 0 leaked slots. Our own version is tested the same way, see [G1](G1-race-tests.md). Built so far: everything except M7 and the bonus. G2 still has to pass on the live site.

## Decisions

**Hosting:** Vercel, Neon and Upstash, all on free plans. The limits are in [deployment](deployment.md).
**AI:** Gemini Flash.

We can't ask the organisers, so where the brief is unclear we accept every reasonable reading:
- **`POST /api/orders` body:** several common field names work. See M2.
- **Who moves an order to ACCEPTED:** the payment webhook does, and we also return 200 if the restaurant sends ACCEPTED afterwards.
- **Amount units:** `total` and the webhook `amount` are integers in the same unit.
