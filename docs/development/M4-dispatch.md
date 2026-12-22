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
6. **No answer:** a delayed `expire` job closes the offer, frees the slot and queues dispatch again.
7. Every second, `sweep()` retries waiting orders and repairs anything lost in a crash.

## Steps
- [ ] Read `reference/dispatch.js` line by line. Write a one-line comment of your own for each function.
- [ ] Port it to TypeScript in `src/modules/dispatch`.
- [ ] In `src/worker/main.ts`, route `dispatch` and `expire` jobs, and run `sweep()` every second without overlapping itself.
- [ ] `GET /api/riders/:id/offers`: that rider's offers where `status = 'PENDING' AND expires_at > now()`, as `{"offers": [{"offer_id", "order_id"}]}`.
- [ ] `POST /api/riders/:id/offers/:offerId/accept`: call `accept()` and map `ApiError` to the standard error format.
- [ ] Validate `offerId` as a UUID. Right now a malformed one causes a Postgres error (a 500).
- [ ] **Fix the 15-minute cut-off.** `sweep()` ignores orders READY for over 15 minutes, so such an order can wait forever even when a rider becomes free next door. Record a `NO_RIDER_AVAILABLE` event for ops once, and keep retrying every 30 seconds.
- [ ] **Save free Redis commands:** give the BullMQ worker `drainDelay: 60`, and move the "remove silent riders" part of `sweep()` to once a minute. `nearby()` already ignores silent riders, so nothing else changes.
- [ ] Shut the worker down cleanly on SIGTERM: finish current jobs, then exit.

## Capacity in the simulator
100 riders × 2 slots = 200, but there are 300 orders. At least 100 must wait for deliveries, so "no rider" always means retry, never fail.

## If you use custom BullMQ job IDs later
- IDs can't contain `:`.
- A finished job that is still stored blocks a new one with the same ID. Use `removeOnComplete: true`.

## Done when
- The [G1 race tests](G1-race-tests.md) pass.
- Killing the worker mid-run and restarting it still delivers every order.

## Explain it back
- **How do you prevent double assignment?** The order row is locked and the update needs `rider_id IS NULL`. Unique indexes allow one pending and one accepted offer per order. A `CHECK` stops a rider going over capacity.
- **What if a rider accepts after the timeout?** 409 `OFFER_EXPIRED`. Accept compares against the database clock, so it holds even if the expiry job is late.
- **Accept and expire run together?** The row lock makes one wait. It then finds the offer is no longer pending.
- **Known limit:** a rider who accepts and then disappears keeps the order. An admin "reassign" action is the next step.
