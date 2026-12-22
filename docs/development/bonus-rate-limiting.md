# Bonus: rate limiting

**Goal:** a live bonus feature that protects expensive routes without ever blocking the judges' simulator.

## Understand first
- **Token bucket:** each user has a bucket that refills steadily. A request takes one token; an empty bucket means 429. It allows short bursts.
- **Why Redis?** All API processes must share the same count.
- **Why a Lua script?** Redis runs it as one step, so two requests can't take the same last token.

## The limits (`src/api/middleware/rate-limit.ts`)

| What | Per | Bucket | Refills | Counted in |
| --- | --- | --- | --- | --- |
| `POST /api/support/ask` | customer | 10 | 10 a minute | Redis |
| Login | address and email | 30 | 30 a minute | Redis |
| Login and register | address | 1,000 | 600 a minute | Redis |
| Every request with a login | user | 5,000 | 300 a second | the API's own memory |
| Payment webhook, `/api/eval/actors` | | no limit | | |

## Steps
- [x] Write the bucket as a Lua script called from one middleware. It uses Redis's clock, because the clocks of several API processes differ.
- [x] Limit by user ID from the token, **not by IP**. The test riders probably share one IP.
- [x] Limit login and register by IP and email, loosely. The email is hashed, so none end up in Redis.
- [x] Be strict only where calls cost money: `/api/support/ask`, about 10 a minute.
- [x] Be generous elsewhere. One test customer might place all 300 orders and read each once a second.
- [x] Count that generous limit in memory. In Redis it would cost a command per request, one simulator run makes 22,000 requests, and Upstash's free plan has 500,000 commands a month.
- [x] Don't limit the payment webhook or `/api/eval/actors`.
- [x] Return 429 with `Retry-After` in the standard error format.
- [x] If Redis fails or takes over half a second, let the request through.

## Done when
- [x] The 11th support question in a burst gets 429, also when 25 arrive at once.
- [x] The simulator at 300 orders gets no 429s (locally, all orders within 24 seconds, 2 API processes).
- [x] The same on the live site: of 25 questions at once, 10 were answered. The simulator got no 429s (150 orders in 1 minute, the same pace as 300 in 2).

## If there's time left
**Batching:** when choosing a rider, prefer one already collecting from the same restaurant who has a free slot. It's a change to the sort order in `dispatch()`, and the safety rules stay the same.

## Explain it back
- What is the difference between a token bucket and "100 requests per minute"? (A fixed window allows a double burst around the minute boundary.)
- Why is a memory count good enough for the generous limit, but not for the AI? (With 3 API processes a user gets 3 times the limit. That's harmless for a safety net, but not when every question costs money.)
- Why is the address part of the login limit? (With the email alone, anyone could lock you out by guessing wrong on purpose. The price: a guesser with many addresses gets more tries.)
- Why let requests through when Redis is down? (The limit protects the service. It shouldn't become the reason it's down.)
