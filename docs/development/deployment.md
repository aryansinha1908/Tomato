# Deployment (free, on Vercel)

**Goal:** a public HTTPS URL that works during judging. Part of the 10 engineering points.

## Where each part runs
- **API:** Vercel Functions. They start on demand and can stay open for at most 5 minutes.
- **Worker:** a Vercel Daemon, a container that stays running. Public beta, production deployments only.
- **Postgres:** Neon free plan.
- **Redis:** Upstash free plan.

Put all four in the same region, or every query pays the travel time.

## Free limits (checked 2026-12-21)
- **Worker: about 17 days a month.** The quota is 420 GB-hours, and a 1 GiB worker uses 24 a day even when idle. When it runs out, dispatch stops until the 1st of the next month (UTC).
- **Neon: 100 compute-hours a month.** At its smallest size (0.25) that's about 16 days. It normally sleeps when idle, but the sweeper keeps it awake whenever the worker runs.
- **Upstash: 500,000 commands a month.**
- **Functions:** 1,000,000 calls and 4 CPU-hours a month.

So run the worker only while testing the live site and during judging. Scale it to 0 at other times.

### Where the Redis commands go (measured with BullMQ 6)
- **Idle worker:** about 36,000 a day by default, or 1,900 with `drainDelay: 60`. Jobs are still picked up at once.
- **One ping:** 5 commands. 100 riders for 2 minutes is about 12,000; for an hour it's 360,000.
- **One job:** 3 to 5 commands sent, but 35 to 45 more run inside BullMQ's scripts. Check on the Upstash dashboard whether those are billed.

Develop against a local Redis if you can. Check usage before judging.

## Steps
- [ ] Install the CLI: `npm i -g vercel`.
- [ ] Check in the Vercel docs which file names it detects as an Express app, and add a small entry file that exports `src/api/app.ts` if needed.
- [ ] Add a `Dockerfile` for the worker. Vercel builds it, so you don't need Docker locally.
- [ ] Declare the worker under `daemons` in `vercel.json`, with 1 instance and `1Gi` memory.
- [ ] Use Neon's pooled URL for the app, and cap its autoscaling at the smallest size.
- [ ] Set the environment variables. For judging: `EVAL_HOOKS_ENABLED=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test`.
- [ ] Run `npm run migrate` against Neon before deploying code that needs the new tables.
- [ ] Turn off deployment protection for the production URL, so the tests can reach it.
- [ ] Check streaming with `curl -N`. Events must arrive one by one.
- [ ] Start and stop the worker with `vercel daemons scale worker <region>=1` and `=0`.
- [ ] After judging, turn the eval hooks off and change the webhook secret.

## Main README checklist
- [ ] What it is, the live URL and `/docs`.
- [ ] Architecture diagram and the "Postgres decides" rule.
- [ ] How to run it and test it, simulator results, and known limits.

## Done when
- The simulator passes against the live URL with the worker running.

## Explain it back
- Why can't the worker be a normal Vercel Function? (Functions run per request and stop. The worker has to keep waiting for jobs.)
- What breaks first at 10 times the traffic? (The free Redis and database quotas, then the single worker. Add workers, then split Redis keys by city.)
