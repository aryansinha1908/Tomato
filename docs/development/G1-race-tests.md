# G1: Race tests for dispatch

**Goal:** prove the M4 guarantees with real Postgres, Redis and BullMQ. Mocks would hide the races.

## Steps
- [ ] Run with `OFFER_TTL_MS=300`, so timeouts happen in milliseconds and the suite stays fast.
- [ ] **Load race:** 100 riders of capacity 2, 300 READY orders, 2 workers. Queue every dispatch job three times, send every accept twice, and time many accepts to land at the deadline. Let some riders never answer.
- [ ] **Accept vs expire:** run both at once, many times. Exactly one wins.
- [ ] **Late accept:** wait past the deadline *without* running the expiry job. Still 409.
- [ ] **Wrong rider:** accepting someone else's offer returns 404.
- [ ] **Everyone full:** the order waits, then is offered once a slot frees.
- [ ] **Crash:** stop the worker mid-run and restart it. Every order is still delivered.
- [ ] **Long wait:** an order READY for 16 minutes is still offered when a rider is free. This fails with the reference code until the M4 fix.

## Check after every test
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

## Explain it back
- Why does the second query matter? (A leaked slot never causes a double assignment. It quietly makes a rider unavailable forever.)
