# M5: Live tracking and ETA

**Goal:** the customer sees status, rider position and a sensible ETA update live. Worth 15 points.

## Understand first
- **SSE (Server-Sent Events):** one HTTP response that stays open while the server keeps sending events.
- **Why not WebSocket?** Data only flows from server to customer. SSE is plain HTTP and works with `curl -N`.
- **Why pub/sub?** The ping may arrive at a different API process from the one holding the customer's connection.

## Steps

### Stream: `GET /api/orders/:id/track`
- [ ] Check access as in M1, using the `Authorization` header.
- [ ] Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Turn off compression here.
- [ ] Subscribe to `order:{id}` **first** and hold incoming events, then send a `snapshot` from Postgres, then release the held ones. The other way round can lose an event in between.
- [ ] Include the `order_events` ID in each status message, and skip any not newer than the snapshot. `acceptOffer` in M4 doesn't publish anything yet, so add `assigned` there.
- [ ] Once a rider is assigned, also subscribe to `rider:{riderId}` and send `location` and `eta` events.
- [ ] End the stream at DELIVERED or CANCELLED, so customers can't keep watching the rider.
- [ ] Close the stream ourselves after 4.5 minutes, because Vercel cuts it at 5. Send `retry: 1000` at the start, so browsers reconnect after a second and get a fresh snapshot.
- [ ] Every 15 seconds, send a heartbeat and re-read the status from Postgres. Pub/sub messages can be lost.
- [ ] Use **one** Redis subscriber connection per API process and share it between all streams.
- [ ] Clean up subscriptions when the client disconnects.

### ETA
- [ ] Travel time = straight-line distance × 1.3 ÷ 25 km/h.
- [ ] **Before pickup:** the longer of remaining prep time and rider → restaurant, plus restaurant → customer, plus a handover buffer.
- [ ] **No rider yet:** add an allowance for finding one.
- [ ] **After pickup:** rider → customer, plus a small buffer.
- [ ] Recompute on each ping. Send `eta_seconds` and `eta_at`.
- [ ] If the rider goes silent, keep the last ETA and send `rider_online: false`.
- [ ] Set `promised_at` to the first ETA when the order is ACCEPTED. M7 uses it to decide what "late" means.

## Done when
- A test client sees snapshot → assigned → location → picked up → delivered, in order.
- The ETA falls as the rider approaches.
- Two API processes work: ping one, stream from the other.

## Explain it back
- Why subscribe before sending the snapshot?
- What happens when a customer's phone drops and reconnects? (They get a fresh snapshot, so nothing needs replaying.)
- Known limit: with 2 orders on one rider, the ETA ignores the other stop.
