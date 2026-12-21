# G2: Simulator

**Goal:** one script that acts like a busy city, using only the public API. It's also our rehearsal for the judges' simulator.

## Steps
- [ ] `npm run simulate -- --url <base> --riders 100 --orders 200 --minutes 2`
- [ ] Create actors through `/api/eval/actors`.
- [ ] **Riders:** ping every 5 seconds, spread out so they don't all ping together. Poll offers, accept most, ignore some, then move step by step to the restaurant and the customer.
- [ ] **Customers:** place orders with an idempotency key and resend about 10% of them. Open the tracking stream on some orders.
- [ ] **Payments:** send signed webhooks and duplicate some.
- [ ] **Restaurants:** mark orders READY after a short, random prep time.
- [ ] Print a report: orders delivered, double assignments, riders over capacity, median and p95 time to first offer, errors by code.
- [ ] Exit with an error if there is any double assignment or over-capacity rider.
- [ ] Also run the judges' numbers: 100 riders and 300 orders in 2 minutes, against the deployed URL.

## Done when
- Both runs finish on the live URL with 0 double assignments, and the report is in the main README.

## Explain it back
- Why test through the public API and not the database? (It also exercises auth, validation and the network, like the judges will.)
