# M6: Payment webhook

**Goal:** accept real payment events, reject forged and replayed ones, and accept an order only after payment. Worth 10 points.

## Understand first
- **Webhook:** the payment provider calls our API when something happens. The URL is public, so anyone could send a fake "paid".
- **HMAC:** a fingerprint of the message made with a shared secret. Without the secret you can't make a valid one.
- **Replay:** resending a real, correctly signed message. The timestamp and event ID stop it.

## Done

### Is it really the provider? (`signature.ts`)
- [x] `POST /api/payments/webhook` is mounted **before** `express.json()` and reads the raw bytes. The signature covers those exact bytes, and parsing then re-encoding JSON can change them.
- [x] `X-Signature: t=<unix seconds>,v1=<hex>`. Missing, malformed or wrong: 401 `INVALID_SIGNATURE`.
- [x] HMAC-SHA256 of `"<t>.<raw body>"`, compared with `crypto.timingSafeEqual`.
- [x] `t` more than 5 minutes from now: 401 `SIGNATURE_EXPIRED`.
- [x] The body is parsed and validated only after that.

### Applying it once (`payment.service.ts`, one transaction)
- [x] Lock the order. Unknown order: 404.
- [x] Insert the event ID with `ON CONFLICT DO NOTHING`. Already there: 200, nothing changes.
- [x] Amount differs from `total`: 422 `AMOUNT_MISMATCH`, and the insert is undone, so the ID can be used again.
- [x] Set `paid_at`, move PLACED to ACCEPTED, add the events, and tell listeners after the commit.

Every 200 says what happened in `result`:
- **`accepted`:** paid, and now ACCEPTED.
- **`duplicate`:** we already had this event.
- **`already_paid`:** a second, different payment. It is recorded as `EXTRA_PAYMENT` so ops can refund it.
- **`refund_due`:** the order was cancelled before the money arrived. It stays CANCELLED and shows `refund_due: true`.
- **`ignored`:** an event type we don't handle.

### Also
- [x] `WEBHOOK_SECRET` is required, at least 16 characters. The judges' value is public, so change it after judging.
- [x] `npm run pay -- <order id> <amount>` plays the provider (`scripts/mock-payment.ts`).
- [x] Text Postgres can't store (the character `\u0000`) is now a 400 everywhere. It was a 500.

## Try it
1. `npm run dev`, then place an order in `/docs` and copy its `id` and `total`.
2. `npm run pay -- <id> <total> --event evt_1` gives `accepted`.
3. Run the same command again: `duplicate`.

## Tests
`tests/payments/webhook.test.ts`: forged, changed, old and future signatures; the same event 10 times at once; two payments at once; wrong amounts; and payment against cancellation at the same moment. Removing the lock, the duplicate check, the amount check or the raw body makes them fail.

## Explain it back
- Why compare with `timingSafeEqual` and not `===`?
- Why both a timestamp and an event ID? (The timestamp stops old replays; the ID stops replays within the 5 minutes.)
- Why return 200 for a duplicate? (Providers retry until they get a 2xx.)
