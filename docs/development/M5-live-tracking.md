# M5: Live tracking and ETA

**Goal:** the customer sees status, rider position and a sensible ETA update live. Worth 15 points.

## Understand first
- **SSE (Server-Sent Events):** one HTTP response that stays open while the server keeps sending events.
- **Why not WebSocket?** Data only flows from server to customer. SSE is plain HTTP and works with `curl -N`.
- **Why pub/sub?** The ping may arrive at a different API process from the one holding the customer's connection.

## How it works
```
status change or accept          rider ping
        |                            |
  Postgres commit                    |
  (order_events row)                 |
        |                            |
  publish order:{id}          publish rider:{id}
        +------------ Redis ---------+
                        |
         API process holding the customer's stream
                        |
     order message: read the new order_events rows, send each one
     rider message: send the position with a new ETA
```
The order message is empty: it only says "look". What the customer sees comes from `order_events`, the order's history in Postgres. The stream remembers the last row it sent and asks for the rows after it. So a lost, repeated or late Redis message can't lose, repeat or reorder a status.

## Steps

### Stream: `GET /api/orders/:id/track` (`src/modules/tracking/`)
- [x] Check access as in M1, using the `Authorization` header, before the stream starts. So a 403 or 404 is a normal JSON error.
- [x] Send a `snapshot` from Postgres, then subscribe to `order:{id}`, then read the history once more. That last read covers anything that happened in between.
- [x] Once a rider is assigned, also subscribe to `rider:{riderId}` and send a `location` event for every ping.
- [x] Every event has the whole current state: status, rider, position and ETA. An app only needs to draw the latest one.
- [x] End the stream at DELIVERED or CANCELLED, so customers can't keep watching the rider.
- [x] Close the stream ourselves after 4.5 minutes, because Vercel cuts it at 5. `retry: 1000` tells browsers to reconnect after a second.
- [x] Every 15 seconds, send a heartbeat and read the history. Pub/sub messages can be lost.
- [x] Use **one** Redis subscriber connection per API process and share it between all streams (`src/infra/pubsub.ts`).
- [x] Clean up subscriptions when the stream ends.

### ETA (`src/modules/orders/eta.ts`)
- [x] Travel time = straight-line distance × 1.3 ÷ 25 km/h.
- [x] **Before READY:** the prep time that is left, plus 5 minutes to find a rider, plus restaurant → customer, plus 2 minutes for the handover. We look for a rider only once the food is ready.
- [x] **READY with a rider:** rider → restaurant → customer, plus the handover.
- [x] **After pickup:** rider → customer, plus the handover.
- [x] Work it out again on each ping. Send `eta_seconds` and `eta_at`.
- [x] If the rider goes silent, send `rider_offline` once and keep the last ETA.
- [x] If nothing happens but time passes (a slow kitchen, no free rider), send an `eta` event when it has slipped by a minute.
- [x] Set `promised_at` to the first ETA when the order is ACCEPTED. M7 uses it to decide what "late" means.

## Done when
- [x] A test client sees snapshot → assigned → location → picked up → delivered, in order.
- [x] The ETA falls as the rider approaches.
- [x] Two API processes work: ping one, stream from the other (`tests/tracking/processes.test.ts`).
- [x] The same on the live site: each event arrives by itself, 0.2 to 0.7 seconds after the request that caused it.

## Explain it back
- Why is the Redis message empty? (Redis suggests, Postgres decides.)
- What if the status changes between the snapshot and the subscription?
- What happens when a customer's phone drops and reconnects? (They get a fresh snapshot, so nothing needs replaying.)
- Known limits: with 2 orders on one rider, the ETA ignores the other stop. On Vercel, a stream whose customer left may stay open until its 4.5 minutes are over.
