# M2: Order state machine and idempotency

**Goal:** illegal status changes are impossible, and a retried request never creates a second order. Worth 15 points.

## Understand first
- **State machine:** a fixed list of allowed moves. Anything not on the list is rejected.
- **Idempotency:** doing it twice has the same effect as once. Phones retry on bad networks, so "place order" needs it.
- **Row lock (`FOR UPDATE`):** the second transaction waits for the first, then sees its result.
- **Let the database enforce rules.** "Check, then write" in application code has a gap between the two steps. Two requests can both pass the check in that gap. A unique constraint or a row lock has no gap.

## Allowed transitions

- **PLACED → ACCEPTED:** payment webhook or restaurant, only if paid.
- **ACCEPTED → READY:** restaurant. Dispatch starts after commit.
- **READY → PICKED_UP → DELIVERED:** assigned rider only. DELIVERED frees a slot.
- **→ CANCELLED:** customer while PLACED; restaurant while PLACED or ACCEPTED; admin until PICKED_UP.

Being assigned a rider is **not** a status. The order stays READY and `rider_id` is filled in.

## Done

### Placing an order: `POST /api/orders` (customers)
- [x] `Idempotency-Key` header required (400 `IDEMPOTENCY_KEY_REQUIRED`). Keys belong to one customer.
- [x] The validated body is hashed (keys sorted) into `request_hash`, so the same meaning with other field names or key order counts as the same request.
- [x] One transaction: look for the key (a shortcut for late retries), then `INSERT ... ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`. Nothing returned means another request won, so its order is returned.
- [x] Same key, same hash: the original order, still 201, with `Idempotent-Replayed: true`. Different hash: 409 `IDEMPOTENCY_KEY_REUSED`.
- [x] `total` is worked out from `menu_items` prices. Any price the client sends for a menu item is ignored.
- [x] Unknown restaurant: 422 `UNKNOWN_RESTAURANT`. Item not on its menu or sold out: 422 `MENU_ITEM_UNAVAILABLE`, naming each item.
- [x] Also accepted: `restaurantId`, `quantity`, `unit_price`, `menuItemId`, and `delivery_location`, `dropoff` or `location` (with `lat`/`lng` or `latitude`/`longitude`) for `drop`.
- [x] Test mode only: items with `name` and `price` instead of `menu_item_id`; no drop means the restaurant's position; no items means one test item costing 100.
- [x] `migrations/002_adhoc_items.sql` lets test items have no `menu_item_id`.

### Changing status: `POST /api/orders/:id/status`
- [x] The moves are a list of data in `src/modules/orders/transitions.ts`. `decide()` reads it, without nested `if`s.
- [x] One transaction: lock the order, decide, update status and timestamp, add an `order_events` row.
- [x] Errors, checked in this order: not your order 403 `FORBIDDEN` (a rider who isn't assigned gets 403 `NOT_ASSIGNED_RIDER`); not on the list 409 `ILLEGAL_TRANSITION`; wrong role 403 `FORBIDDEN`; unpaid 409 `PAYMENT_REQUIRED`.
- [x] Repeating a move that already happened returns 200 and changes nothing. This covers a restaurant sending ACCEPTED after the webhook did it, and any retry.
- [x] DELIVERED frees the rider's slot.
- [x] CANCELLED cancels the live offer (PENDING or ACCEPTED) and frees that rider's slot. `refund_due` is true when a paid order is cancelled.
- [x] Locks are taken order, then offer, then rider, as in `dispatch.js`.
- [x] After commit, `emitOrderChange()` tells listeners. A failing listener is logged, never fails the request.

### Reading
- [x] `GET /api/orders/:id`: its customer, its restaurant, its rider (or a rider it is offered to) and admins. Others get 403.
- [x] `GET /api/orders?status=`: your 50 most recent. Riders see the ones assigned to them; admins see all.
- [x] `migrations/003_order_list_indexes.sql` adds indexes so restaurants and riders list theirs quickly.

### Menus (so orders work outside test mode)
- [x] `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, and `POST /api/restaurants/:id/menu` (only for your own restaurant).

## Left for later
- **Dispatch on READY (M4):** the worker will call `onOrderChange` and queue a dispatch job when an order moves to READY. Until then nothing listens. The sweep will also catch READY orders whose job was lost.
- **Publishing to `order:{id}` (M5):** added with live tracking, with its subscribers and a plan for when Redis is down.
- **Payment webhook (M6):** reuses `lockOrder` and `applyTransition`.

## Tests
- `tests/orders/transitions.test.ts`: all 144 cases (6 from × 6 to × 4 roles) over HTTP. The rules are written out again in the test, so a change to the code's table must match them.
- `tests/orders/create.test.ts`: 50 requests with one key at once, 5 times, give one order each time. Removing `ON CONFLICT` makes it fail.
- `tests/orders/status.test.ts`: 10 identical READY requests give one change; READY and CANCELLED at once give one winner. Removing `FOR UPDATE` makes it fail. Also covers slots, refunds and listeners.

## Where to look
- `src/modules/orders/transitions.ts`: the rules.
- `src/modules/orders/order.service.ts`: create, read, change status.
- `src/modules/orders/order.queries.ts`: SQL shared with M4 and M6.
- `src/modules/orders/order.schema.ts`: input shapes and field-name variants.

## Explain it back
- Two identical requests arrive in the same millisecond. What stops two orders? (The unique constraint, not an `if`.)
- Why is "assigned" not a status?
- A restaurant marks an order READY while an admin cancels it. What makes one wait for the other, and what does the second one see?
- Why is the dispatch job queued *after* the commit, and what happens if the process dies between the commit and queueing it?
