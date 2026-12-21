# M3: Rider locations

**Goal:** store a ping from every rider every 5 seconds cheaply, find the nearest rider fast, and notice when one goes silent. Worth 10 points.

## Understand first
- **Redis** keeps data in memory, so writes are very fast.
- **Redis GEO** stores points and answers "who is within 3 km, nearest first?" (`GEOSEARCH`).
- **Why not Postgres?** Only the latest position matters. Writing every ping to disk is work for data we throw away 5 seconds later.
- **Pub/sub:** Redis passes a message to whoever is listening now. It isn't stored.

## What we store
- `riders:geo`: each rider's latest position.
- `riders:seen`: each rider's last ping time. GEO entries can't expire one by one, so this is how we detect silence.

## Steps
- [ ] `POST /api/riders/:id/location` with `{lat, lng}`; the rider's own token only.
- [ ] Validate `lat` within ±85.05 and `lng` within ±180. **Redis GEO rejects latitudes beyond ±85.05, but `ping()` doesn't notice:** the position isn't saved, yet the rider is still marked as seen.
- [ ] Use `ping()` from `dispatch.js`: `GEOADD`, `ZADD` and `PUBLISH` in one round trip. Longitude comes first.
- [ ] Check the results of `.exec()`, since a failed command inside it doesn't throw.
- [ ] Return 204 with no Postgres write.
- [ ] Use `nearby()`, which ignores riders silent for 60 seconds **at query time**. The sweeper's cleanup is only housekeeping.
- [ ] Add `online` and `last_seen` to the rider data that ops can see.

## Done when
- The nearest of several riders comes first, and one silent for 61 seconds isn't returned.
- A latitude of 86 returns 400.
- A k6 test sends 500 pings a second; record the p95 latency for the README.

## Explain it back
- How do location writes scale? (One entry per rider, overwritten each time, so memory depends on riders, not pings. 2,500 riders is 500 pings a second. Beyond one Redis, split keys by city.)
- What if Redis restarts and loses every position? (Riders ping again within 5 seconds.)
