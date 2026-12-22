# M4: Dispatch

**Goal:** offer each READY order to the nearest free rider, move on after 30 seconds, and never assign twice or exceed capacity. Worth 20 points, the most of any area.

## Understand first
- **Race condition:** two things check "is this free?" at once, both see yes, and both take it.
- **The fix:** check and change in one step, inside the database: `UPDATE ... WHERE rider_id IS NULL`. Only one can succeed.
- **Job queue:** a to-do list in Redis. A job may run twice, so running it twice must be harmless.
- **Slot reservation:** a slot is taken when the offer is *sent*. Otherwise a rider with 2 slots could be offered 5 orders and have 3 accepts fail.

## The flow
1. READY commits, and a `dispatch` job is queued.
2. The worker asks Redis for online riders within 3 km (5 km after 10 seconds, 8 km after 20).
3. It keeps riders with a free slot, sorted by how often they've been asked about this order, then distance.
4. One transaction locks the order, inserts the offer and reserves the slot.
5. **Accepted in time:** one transaction accepts the offer and sets `rider_id`.
6. **No answer:** a delayed `expire` job closes the offer, frees the slot and asks the next rider.
7. Every second, `sweep()` retries waiting orders and repairs anything lost in a crash.

## Where it is
Read them in this order, in `src/modules/dispatch`:
1. `dispatch.service.ts`: `dispatch`, `offerToBest`, `sendOffer`, `closeOffer`, `expire`.
2. `offer.service.ts`: `acceptOffer`, the only place a rider is assigned.
3. `sweep.ts`: the safety net.
4. `dispatch.queue.ts`: adds jobs.

`src/worker/main.ts` runs the jobs, and `src/worker/sweeper.ts` runs the sweep every second, never two at once.

## Endpoints
- `GET /api/riders/:id/offers`: `{"offers": [{"offer_id", "order_id"}]}`, open offers only.
- `POST /api/riders/:id/offers/:offerId/accept`: the order. Accepting again gives the same answer.
  - 404 `OFFER_NOT_FOUND`: not this rider's offer. 403: not this rider's URL.
  - 409 `OFFER_EXPIRED`: too late. 409 `OFFER_CANCELLED`: the order was cancelled.

## What differs from `reference/dispatch.js`
- **Long waits:** the reference stopped retrying after 15 minutes, so an order could wait forever. Now it records `NO_RIDER_AVAILABLE` once for ops and retries every 30 seconds.
- **Sweep:** it searches once per restaurant, not once per order, and skips orders with no free rider nearby. 100 waiting orders at 3 restaurants cost a few Redis commands a second, not 200.
- **Expiry:** the job looks for the next rider itself. Queueing another job would cost about 40 more Redis commands.
- **Malformed offer ID:** 400. It was a 500.
- **Idle worker:** `drainDelay: 60` cuts its Redis use from about 36,000 commands a day to 1,900.
- **Redis down:** marking an order READY still works, within 2 seconds, and the sweep offers it later. When Redis returns, the API reconnects within about a second.

## Capacity in the simulator
100 riders × 2 slots = 200, but there are 300 orders. At least 100 must wait for deliveries, so "no rider" always means retry, never fail.

## Tests
See [G1](G1-race-tests.md).

## Explain it back
- **How do you prevent double assignment?** The order row is locked and the update needs `rider_id IS NULL`. Unique indexes allow one pending and one accepted offer per order. A `CHECK` stops a rider going over capacity.
- **What if a rider accepts after the timeout?** 409 `OFFER_EXPIRED`. Accept compares against the database clock, so it holds even if the expiry job is late.
- **Accept and expire run together?** The row lock makes one wait. It then finds the offer is no longer pending.
- **Known limit:** a rider who accepts and then disappears keeps the order. An admin "reassign" action is the next step.
