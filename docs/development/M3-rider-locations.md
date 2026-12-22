# M3: Rider locations

**Goal:** store a ping from every rider every 5 seconds cheaply, find the nearest rider fast, and notice when one goes silent. Worth 10 points.

## Understand first
- **Redis** keeps data in memory, so writes are very fast.
- **Redis GEO** stores points and answers "who is within 3 km, nearest first?" (`GEOSEARCH`).
- **Why not Postgres?** Only the latest position matters. Writing every ping to disk is work for data we throw away 5 seconds later.
- **Pub/sub:** Redis passes a message to whoever is listening now. It isn't stored.
- **Pipeline:** several commands sent in one round trip.

## What we store
- `riders:geo`: each rider's latest position.
- `riders:seen`: each rider's last ping time. GEO entries can't expire one by one, so this is how we detect silence.

## Done

### Pings (`location.store.ts`)
- [x] `POST /api/riders/:id/location` with `{lat, lng}`, using the rider's own token. Returns 204 and never touches Postgres.
- [x] `lat` must be within ±85.05. Redis can't store more, and would still have marked the rider as online.
- [x] Saving the position, saving the time and publishing go out in one pipeline: 3 commands. Each result is checked, because a failed command in a pipeline doesn't throw.
- [x] Redis down: 503 `LOCATION_NOT_SAVED`. The app just sends the next ping.

### Finding riders
- [x] `nearby()` returns online riders within a radius, nearest first. It checks for silence **on every search**, so a rider silent for 60 seconds never gets an offer, even if cleanup is late.
- [x] Once a minute the worker removes the positions of silent riders. Last-seen times stay for a day.
- [x] `GET /api/riders` (admins) shows the 100 riders heard from most recently, with `online` and `last_seen`.

## Measured
500 pings a second for 10 seconds, everything on one laptop: 0 failed, median 3.8 ms, **p95 8.0 ms**, p99 15.7 ms. 2,500 riders make 500 pings a second.

Repeat it with `npm run load:pings`. It needs `EVAL_HOOKS_ENABLED=true` and a **local** Redis: 20 seconds would use 30,000 of the free Upstash commands.

## Tests
`tests/locations/location.test.ts`: order and distance, silence after 61 seconds, latitude 86, someone else's account, Redis failing, and cleanup.

## Explain it back
- How do location writes scale? (One entry per rider, overwritten each time, so memory depends on riders, not pings. Beyond one Redis, split keys by city.)
- What if Redis restarts and loses every position? (Riders ping again within 5 seconds.)
- Why check for silence when searching, and not only in the cleanup?
