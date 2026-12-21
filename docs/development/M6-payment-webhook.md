# M6: Payment webhook

**Goal:** accept real payment events, reject forged and replayed ones, and accept an order only after payment. Worth 10 points.

## Understand first
- **Webhook:** the payment provider calls our API when something happens. The URL is public, so anyone could send a fake "paid".
- **HMAC:** a fingerprint of the message made with a shared secret. Without the secret you can't make a valid one.
- **Replay:** resending a real, correctly signed message. The timestamp and event ID stop it.

## Steps
- [ ] Mount `POST /api/payments/webhook` with `express.raw({ type: '*/*' })` **before** `express.json()`. The signature covers the exact bytes, and parsing then re-encoding JSON can change them.
- [ ] Parse `X-Signature: t=<unix seconds>,v1=<hex>`. Missing or malformed: 401.
- [ ] Reject if `t` is more than 5 minutes from now: 401.
- [ ] Compute HMAC-SHA256 of `"<t>.<raw body>"` and compare with `crypto.timingSafeEqual`. Check the lengths match first, because it throws if they differ.
- [ ] Only then parse and validate the JSON.
- [ ] Ignore event types we don't handle, with 200.
- [ ] In one transaction:
  1. Lock the order. Unknown order: 404 (without this check, the foreign key error becomes a 500).
  2. Insert the event ID with `ON CONFLICT DO NOTHING`. Already there: return 200 and change nothing.
  3. Amount differs from `total`: roll back, 422 `AMOUNT_MISMATCH`.
  4. Set `paid_at`, move PLACED to ACCEPTED, add an `order_events` row.
- [ ] If the order is already paid under another event ID, record it and change nothing else.
- [ ] If the order was cancelled before payment arrived, set `paid_at` but keep it CANCELLED, so it shows `refund_due`.
- [ ] Set `WEBHOOK_SECRET=whsec_aiopen_r2_test` on the deployment. It's public in the brief, so use it only for judging.
- [ ] Add `scripts/mock-payment.ts`, which signs and sends an event.

## Done when
Tests cover: valid, changed body, wrong secret, old timestamp, missing header, the same event 10 times in parallel, wrong amount, unknown order, and a restaurant accepting an unpaid order (409).

## Explain it back
- Why compare with `timingSafeEqual` and not `===`?
- Why both a timestamp and an event ID? (The timestamp stops old replays; the ID stops replays within the 5 minutes.)
- Why return 200 for a duplicate? (Providers retry until they get a 2xx.)
