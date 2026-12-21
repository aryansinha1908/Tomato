# M1: Auth and roles

**Goal:** every request has a known user and role, bad input is rejected, and every error looks the same. Worth 10 points with the docs.

## Understand first
- **JWT:** a signed note saying "this is user X with role Y". The server checks the signature, so it needs no database lookup.
- **Authentication vs authorisation:** who you are (401 if unknown) vs what you may do (403 if not allowed).
- **Role isn't enough.** A customer may only see *their own* order. Check ownership too.

## Steps
- [ ] `POST /api/auth/register` and `/login`, with bcrypt password hashes.
- [ ] Never allow `role: "admin"` at registration. Create admins with a seed script.
- [ ] `requireAuth` middleware: verify the token, pin the algorithm to HS256, set `req.user = { id, role }`.
- [ ] `requireRole(...)` middleware, plus ownership checks: the `:id` in `/api/riders/:id/...` must equal the token's user ID.
- [ ] Order access: its customer, its restaurant, its assigned rider, or an admin. Everyone else gets 403.
- [ ] `validate(schema)` middleware using Zod for body, params and query. Validate every `:id` as a UUID; otherwise Postgres throws on a malformed one and the caller sees a 500.
- [ ] One error handler, one format:
  ```json
  { "error": { "code": "ORDER_NOT_FOUND", "message": "Order not found", "details": [] } }
  ```
- [ ] Generate OpenAPI from the Zod schemas and serve it at `/docs`.

### Eval hook: `POST /api/eval/actors`
- [ ] Register the route only when `EVAL_HOOKS_ENABLED=true`. It gives out tokens with no login, so turn it off after judging.
- [ ] Insert all actors in one transaction with bulk inserts. Skip password hashing, which would make it slow.
- [ ] Put restaurants **exactly** at `near`.
- [ ] Leave riders offline until their first ping, so an invented position can't beat the rider under test.
- [ ] Return exactly the response shape in the brief. Cap each count (for example, 1,000).

## Done when
- Tests cover: no token (401), wrong role (403), another customer's order (403), malformed ID (400), extra admin signup (rejected).
- The eval hook returns 404 when the flag is off.

## Explain it back
- What is inside a JWT, and why can't a user change their role in it?
- What is the downside of JWTs? (You can't easily revoke one before it expires.)
