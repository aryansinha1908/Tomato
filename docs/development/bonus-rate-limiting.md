# Bonus: rate limiting

**Goal:** a live bonus feature that protects expensive routes without ever blocking the judges' simulator.

## Understand first
- **Token bucket:** each user has a bucket that refills steadily. A request takes one token; an empty bucket means 429. It allows short bursts.
- **Why Redis?** All API processes must share the same count.
- **Why a Lua script?** Redis runs it as one step, so two requests can't take the same last token.

## Steps
- [ ] Write the bucket as a Lua script called from one middleware.
- [ ] Limit by user ID from the token, **not by IP**. The test riders probably share one IP.
- [ ] Limit login and register by IP and email, loosely.
- [ ] Be strict only where calls cost money: `/api/support/ask`, about 10 a minute.
- [ ] Be generous elsewhere. One test customer might place all 300 orders, and a rider may poll offers several times a second.
- [ ] Don't limit the payment webhook or `/api/eval/actors`.
- [ ] Return 429 with `Retry-After` in the standard error format.
- [ ] If Redis fails, let the request through.

## Done when
- The 11th support question in a minute gets 429.
- The simulator at 300 orders gets no 429s.

## If there's time left
**Batching:** when choosing a rider, prefer one already collecting from the same restaurant who has a free slot. It's a change to the sort order in `dispatch()`, and the safety rules stay the same.

## Explain it back
- What is the difference between a token bucket and "100 requests per minute"? (A fixed window allows a double burst around the minute boundary.)
