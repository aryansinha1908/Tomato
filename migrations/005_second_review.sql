-- Fixes from the second review. As in 004, everything here only adds, so the code that is already running
-- keeps working while this is applied. Run it before deploying the code that needs it.
SET LOCAL lock_timeout = '10s';
-- All locks at once, and in the order in which the running code takes them: placing an order reads the menu first.
-- So neither can hold what the other is waiting for. If it still fails, nothing has changed: run it again.
LOCK TABLE problems, menu_items, orders, order_events, riders IN ACCESS EXCLUSIVE MODE;

-- ---------- orders ----------
-- Where an order is picked up, and how long its kitchen planned, is fixed when it is placed. If the restaurant
-- moves or changes its cooking time later, that is only for new orders.
ALTER TABLE orders ADD COLUMN pickup_lat double precision;
ALTER TABLE orders ADD COLUMN pickup_lng double precision;
ALTER TABLE orders ADD COLUMN prep_minutes int;
ALTER TABLE orders ADD COLUMN address text;                      -- flat, floor, gate code: for the rider only
ALTER TABLE orders ADD COLUMN remakes int NOT NULL DEFAULT 0;    -- how often the food got lost and is cooked again
UPDATE orders o SET pickup_lat = r.lat, pickup_lng = r.lng, prep_minutes = r.prep_minutes,
       -- To the second, a promise gives away how far the customer lives. In steps of 5 minutes, it doesn't.
       promised_at = CASE WHEN o.drop_is_exact
         THEN o.accepted_at + ceil(extract(epoch FROM o.promised_at - o.accepted_at) / 300) * interval '5 minutes' END
  FROM restaurants r WHERE r.id = o.restaurant_id;
ALTER TABLE orders ALTER COLUMN pickup_lat SET NOT NULL;
ALTER TABLE orders ALTER COLUMN pickup_lng SET NOT NULL;
ALTER TABLE orders ALTER COLUMN prep_minutes SET NOT NULL;

-- A trigger and not the API, so that the old code, which doesn't know these columns, fills them in too.
CREATE FUNCTION copy_restaurant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT lat, lng, prep_minutes INTO NEW.pickup_lat, NEW.pickup_lng, NEW.prep_minutes
    FROM restaurants WHERE id = NEW.restaurant_id;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_copy_restaurant BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION copy_restaurant();

CREATE INDEX orders_cancelled ON orders (cancelled_at) WHERE status = 'CANCELLED';
-- How often a rider gave an order back lately.
CREATE INDEX order_events_given_back ON order_events (actor_id, created_at) WHERE type = 'RIDER_REMOVED';
-- What people wrote, until it is forgotten.
CREATE INDEX order_events_texts ON order_events (created_at)
  WHERE data <> '{}' AND (type IN ('SUPPORT_ANSWERED', 'CUSTOMER_REPORT') OR data ? 'reason');

-- ---------- accounts ----------
-- Who approved or blocked an account, and what a restaurant changed about itself. Logs only last an hour.
CREATE TABLE account_events (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id),
  type       text NOT NULL,                       -- STATUS_CHANGED, RESTAURANT_CHANGED
  data       jsonb NOT NULL DEFAULT '{}',
  actor_id   uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_events_user ON account_events (user_id, id);
CREATE INDEX account_events_actor ON account_events (actor_id);

-- Logging out one device makes its token useless. Kept until the token would have expired anyway.
CREATE TABLE logouts (
  token_id   uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL
);
CREATE INDEX logouts_user ON logouts (user_id);

ALTER TABLE riders ADD COLUMN paused_until timestamptz;          -- gave too many orders back: no offers until then
ALTER TABLE menu_items ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX users_test_actors ON users (created_at) WHERE is_test AND email IS NULL;

-- ---------- problems ----------
ALTER TABLE problems ADD COLUMN reply text;                      -- what we answered the customer
CREATE INDEX problems_order ON problems (order_id);
-- Deleting a user looks for them here.
CREATE INDEX problems_resolved_by ON problems (resolved_by) WHERE resolved_by IS NOT NULL;
CREATE INDEX refunds_admin ON refunds (admin_id);

-- Postgres stops any query after 10 seconds, also outside transactions. Without this, a slow one goes on
-- after the app has given up on it. It applies to connections opened from now on.
DO $$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET statement_timeout = ''10s''', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'Could not set statement_timeout: only the owner of the database can';
END $$;
