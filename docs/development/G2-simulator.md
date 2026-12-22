# G2: Simulator

**Goal:** one script that acts like a busy city, using only the public API. It's also our rehearsal for the judges' simulator.

```bash
npm run simulate                                        # local: 100 riders, 300 orders in 2 minutes
npm run simulate -- --url https://tomato-backend-kohl.vercel.app
npm run simulate -- --riders 20 --orders 40 --minutes 0.5
```
It needs `EVAL_HOOKS_ENABLED=true` on the server and the server's `WEBHOOK_SECRET` in your `.env`. It creates test users and orders in whatever database the server uses.

**Watch the free quotas.** One full run sends about 3,000 pings and 15,000 offer checks. Rehearse locally and run it on the live site only once or twice.

## What it does (`scripts/simulate.ts`)
- [x] Creates actors through `/api/eval/actors`.
- [x] **Riders:** ping every 5 seconds, spread out. Check for offers every second, ignore 10%, and accept some twice. Half of the ignored offers are accepted too late, which must fail. They drive about 30 times faster than a real scooter.
- [x] **Customers:** place orders evenly over the time given. 10% tap twice with the same idempotency key. 30 of them watch the live stream.
- [x] **Payments:** signed webhooks, 10% sent three times at once.
- [x] **Restaurants:** mark orders READY after 1 to 7 seconds.
- [x] At the end, asks the API how every order ended, instead of trusting its own notes.
- [x] Prints a report, and exits with an error if anything is wrong: a double assignment, a rider over capacity, a duplicate order, a late accept that worked, an undelivered order, a broken stream or any unexpected answer.

## Done when
- [x] It passes locally against two API processes and two workers.
- [x] It passes on the live URL with 100 riders and 300 orders in 2 minutes (2026-12-22), and the report is in the main README.

## Explain it back
- Why test through the public API and not the database? (It also exercises auth, validation and the network, like the judges will.)
