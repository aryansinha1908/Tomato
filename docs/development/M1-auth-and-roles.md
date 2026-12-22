# M1: Auth and roles

**Goal:** every request has a known user and role, bad input is rejected, and every error looks the same. Worth 10 points with the docs.

## Understand first
- **JWT:** a signed note saying "this is user X with role Y". The server checks the signature, so it needs no database lookup.
- **Authentication vs authorisation:** who you are (401 if unknown) vs what you may do (403 if not allowed).
- **Role isn't enough.** A customer may only see *their own* order. Check ownership too.

## Done
- [x] `POST /api/auth/register`, `POST /api/auth/login` and `GET /api/auth/me`. Passwords are stored as bcrypt hashes.
- [x] Registering as `admin` is refused. `npm run create-admin` makes one.
- [x] `requireAuth`: checks the token and accepts only HS256. Tokens last 24 hours.
- [x] `requireRole(...)`: 403 for the wrong role. `requireSelf`: 403 unless the `:id` in the URL is your own.
- [x] `validate(schema, input)`: a 400 listing every problem. Malformed IDs stop here.
- [x] One error handler, one format:
  ```json
  { "error": { "code": "ORDER_NOT_FOUND", "message": "Order not found", "details": [] } }
  ```
- [x] `/docs` and `/openapi.json`, built from the same Zod schemas that check requests.
- [x] `POST /api/eval/actors`, which exists only when `EVAL_HOOKS_ENABLED=true`. Restaurants are exactly at `near`; riders stay offline until their first ping.
- [x] Tests run on a real, temporary Postgres 18 (`tests/helpers/database.ts`), never on your own database.

## Left for later
- Order access (its customer, restaurant, assigned rider or an admin) comes with orders in M2.
- `requireRole` and `requireSelf` are first used by real routes in M2 and M3. Until then, tests use a small app.

## Where to look
- `src/modules/auth/`: schemas, tokens, service, routes.
- `src/api/middleware/`: `auth.ts` and `errors.ts`.
- `src/shared/`: `ApiError` and `validate`.

## Explain it back
- What is inside a JWT, and why can't a user change their role in it?
- What is the downside of JWTs? (You can't easily revoke one before it expires.)
- Five requests register the same email at the same moment. Why does only one succeed, and why wouldn't "check if the email exists, then insert" be enough?
- Why does login give the same answer, in the same time, for a wrong password and an unknown email?
