# G1: Race tests for dispatch

**Goal:** prove the M4 guarantees with real Postgres, Redis and BullMQ. Mocks would hide the races.

## Done
- [x] **Load race** (`race.test.ts`): 300 READY orders at once, 100 riders of capacity 2, 2 worker processes, offers that last 300 ms. Every dispatch job is queued three times and every accept is sent twice. About 20% of offers are ignored and 30% are answered around the deadline.
- [x] **Crash:** in the middle of that run, both workers are killed with `SIGKILL` and restarted.
- [x] **Accept vs expire:** 60 rounds around the deadline. Exactly one wins, and each side wins some rounds.
- [x] **Accept vs cancel:** 20 rounds. The order ends cancelled and the slot is free.
- [x] **Late accept:** 409 with no expiry job run.
- [x] **Wrong rider:** 404 for someone else's offer.
- [x] **Everyone full:** the order waits, then is offered once a slot frees.
- [x] **Long wait:** an order READY for 16 minutes is still offered.
- [x] **Redis outage** (`queue.test.ts`): the queue works again after Redis was down, at startup or later.

## Result
Five load races in a row, about 9 seconds each: 300 of 300 delivered every time, 0 double assignments, 0 leaked slots, with 250 to 480 late accepts refused per run.

Removing any one of these makes tests fail: the order lock, the deadline check, the `PENDING` check on expiry, giving the slot back, the silence check, the "asked least" order, the long-wait retry.

## Checked after every dispatch test
```sql
-- No order assigned twice: expect 0 rows
SELECT order_id FROM order_events WHERE type = 'RIDER_ASSIGNED'
GROUP BY order_id HAVING count(*) > 1;

-- slots_used matches reality: expect 0 rows
SELECT r.id FROM riders r
WHERE r.slots_used <>
      (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')
    + (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'));
```

## How the tests stay separate
The sweep acts on every waiting order it can see. So each test file gets its own copy of the database and its own Redis database (`tests/helpers/isolate.ts`).

## Explain it back
- Why does the second query matter? (A leaked slot never causes a double assignment. It quietly makes a rider unavailable forever.)
- Why kill the workers with `SIGKILL` and not `SIGTERM`? (`SIGTERM` lets them finish their jobs. A crash doesn't.)
