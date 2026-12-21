# M2: Order state machine and idempotency

**Goal:** illegal status changes are impossible, and a retried request never creates a second order. Worth 15 points.

## Understand first
- **State machine:** a fixed list of allowed moves. Anything not on the list is rejected.
- **Idempotency:** doing it twice has the same effect as once. Phones retry on bad networks, so "place order" needs it.
- **Row lock (`FOR UPDATE`):** the second transaction waits for the first, then sees its result.

## Allowed transitions

- **PLACED → ACCEPTED:** payment webhook or restaurant, only if paid.
- **ACCEPTED → READY:** restaurant. Queue dispatch after commit.
- **READY → PICKED_UP → DELIVERED:** assigned rider only. DELIVERED frees a slot.
- **→ CANCELLED:** customer while PLACED; restaurant while PLACED or ACCEPTED; admin until PICKED_UP.

Being assigned a rider is **not** a status. The order stays READY and `rider_id` is filled in.

## Steps

### Create an order
- [ ] Require the `Idempotency-Key` header (400 if missing).
- [ ] Hash the validated body into `request_hash`.
- [ ] In one transaction: `INSERT ... ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`. If nothing returns, select the existing order.
- [ ] Same hash: return the original order. Different hash: 409 `IDEMPOTENCY_KEY_REUSED`.
- [ ] Work out `total` on the server from `menu_items` prices.
- [ ] Every response includes `id`, `status` and `total`.

### Items without a menu
Eval restaurants come back with only an ID and token, so tests can't know any `menu_item_id`. The schema requires one, so those orders would fail.
- [ ] Add `migrations/002_adhoc_items.sql`:
  ```sql
  ALTER TABLE order_items DROP CONSTRAINT order_items_pkey;
  ALTER TABLE order_items ALTER COLUMN menu_item_id DROP NOT NULL;
  ALTER TABLE order_items ADD COLUMN line_no int NOT NULL;
  ALTER TABLE order_items ADD PRIMARY KEY (order_id, line_no);
  ```
- [ ] Accept `{name, price, qty}` items only when `EVAL_HOOKS_ENABLED=true`. In production this would let customers set their own prices.

### Order body
The brief doesn't define it and we can't ask, so accept the likely variants and turn them into one shape before validating.
- [ ] Our documented shape, shown with an example in `/docs`:
  ```json
  { "restaurant_id": "uuid", "items": [{ "name": "Dosa", "price": 120, "qty": 1 }], "drop": { "lat": 12.97, "lng": 77.59 } }
  ```
- [ ] Also accept `restaurantId`, `quantity`, `unit_price`, and `delivery_location`, `dropoff` or `location` for `drop`.
- [ ] In eval mode only: a missing drop location becomes the restaurant's position, and missing `items` becomes one default item.
- [ ] Still reject what is clearly wrong with 400: no restaurant, an empty `items` list, a negative price, a zero quantity.

### Change status: `POST /api/orders/:id/status`
- [ ] Write the transition list as data (from, to, roles, condition), not nested `if`s.
- [ ] In one transaction: lock the order, check the transition, update status and timestamp, insert an `order_events` row.
- [ ] Illegal move: 409 `ILLEGAL_TRANSITION`. Unpaid: 409 `PAYMENT_REQUIRED`. Not the assigned rider: 403.
- [ ] If the restaurant sends ACCEPTED on an already ACCEPTED order, return 200 with no change.
- [ ] After commit, publish to `order:{id}`; on READY also call `enqueue(orderId)`. If the process dies first, the sweeper repairs it.
- [ ] **DELIVERED:** call `releaseSlot`.
- [ ] **CANCELLED:** set the live offer (PENDING or ACCEPTED) to CANCELLED and release that rider's slot. If `paid_at` is set, show `refund_due: true`.
- [ ] Always lock in the same order as `dispatch.js`: order, then offer, then rider. A different order risks deadlocks.

## Done when
- A test tries every from/to pair and only the listed ones pass.
- 50 parallel creates with one key produce one order.
- Cancelling with a pending or accepted offer returns the rider's slot.

## Explain it back
- Two identical requests arrive in the same millisecond. What stops two orders? (The unique constraint, not an `if`.)
- Why is "assigned" not a status?
