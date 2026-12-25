-- Everything here only adds, so the code that is already running keeps working while this is applied.
-- Run it before deploying the code that needs it.

-- Orders first, as the running code does, so that the two can't wait for each other. If something else holds
-- a lock for long, this fails and nothing has changed: run it again.
SET LOCAL lock_timeout = '10s';
LOCK TABLE orders, order_items, offers, payment_events, menu_items, restaurants, users IN ACCESS EXCLUSIVE MODE;

-- ---------- accounts ----------
-- pending: a new rider or restaurant, until an admin approves it. blocked: can't do anything any more.
ALTER TABLE users ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'blocked'));
-- Every token carries this number. Raising it makes all older tokens useless: that is how logging out works.
ALTER TABLE users ADD COLUMN token_version int NOT NULL DEFAULT 0;
-- Made in test mode. Such accounts stop working when test mode is switched off.
ALTER TABLE users ADD COLUMN is_test boolean NOT NULL DEFAULT false;
UPDATE users SET is_test = true WHERE email IS NULL OR email LIKE '%@example.com';

-- ---------- restaurants ----------
ALTER TABLE restaurants ADD COLUMN accepting_orders boolean NOT NULL DEFAULT true;
CREATE INDEX restaurants_place ON restaurants (lat, lng);
-- An order keeps its own copy of the name and price, so a dish that was ordered can still be removed.
ALTER TABLE order_items DROP CONSTRAINT order_items_menu_item_id_fkey;
ALTER TABLE order_items ADD CONSTRAINT order_items_menu_item_id_fkey
  FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE SET NULL;
CREATE INDEX order_items_menu_item ON order_items (menu_item_id) WHERE menu_item_id IS NOT NULL;

-- ---------- orders ----------
ALTER TABLE orders ADD COLUMN notes text;           -- what the customer wrote, such as an allergy
ALTER TABLE orders ADD COLUMN cancel_reason text;
ALTER TABLE orders ADD COLUMN refund_owed int NOT NULL DEFAULT 0 CHECK (refund_owed >= 0); -- still to be paid back
ALTER TABLE orders ADD COLUMN refunded    int NOT NULL DEFAULT 0 CHECK (refunded >= 0);    -- paid back so far
-- Until now nobody kept track of this: orders that were cancelled after the payment, or paid twice.
UPDATE orders o SET refund_owed = p.paid - CASE WHEN o.status = 'CANCELLED' THEN 0 ELSE o.total END
  FROM (SELECT order_id, sum(amount)::int AS paid FROM payment_events GROUP BY order_id) p
 WHERE p.order_id = o.id AND p.paid > CASE WHEN o.status = 'CANCELLED' THEN 0 ELSE o.total END;
-- 30 days after an order ended, only the rough area of its address is kept.
ALTER TABLE orders ADD COLUMN drop_is_exact boolean NOT NULL DEFAULT true;

CREATE INDEX orders_recent        ON orders (placed_at DESC, id DESC);
CREATE INDEX orders_status_recent ON orders (status, placed_at DESC, id DESC);
CREATE INDEX orders_unfinished    ON orders (promised_at) WHERE status IN ('ACCEPTED', 'READY', 'PICKED_UP');
CREATE INDEX orders_unpaid        ON orders (placed_at) WHERE status = 'PLACED';
CREATE INDEX orders_delivered     ON orders (delivered_at) WHERE status = 'DELIVERED';
CREATE INDEX orders_refund_owed   ON orders (placed_at DESC, id DESC) WHERE refund_owed > 0;
CREATE INDEX orders_rider_active  ON orders (rider_id) WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_exact_drop    ON orders (placed_at) WHERE drop_is_exact;

-- Finds riders who stopped answering.
CREATE INDEX offers_rider_recent ON offers (rider_id, created_at);

-- ---------- money going back ----------
-- As for payments, the provider's own id is the key, so one refund can't be recorded twice.
CREATE TABLE refunds (
  id         text PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  amount     int  NOT NULL CHECK (amount > 0),
  admin_id   uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_order ON refunds (order_id);
CREATE INDEX payment_events_order ON payment_events (order_id);

-- ---------- what a person has to look at ----------
CREATE TABLE problems (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,                      -- PAYMENT_FAILED, CUSTOMER_REPORT, ORDER_STUCK, ...
  subject     text NOT NULL,                      -- the order or payment event it is about
  order_id    uuid REFERENCES orders(id),         -- null if the order doesn't exist
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  note        text,
  UNIQUE (kind, subject)                          -- a payment event sent 50 times is still one problem
);
CREATE INDEX problems_open ON problems (created_at DESC) WHERE resolved_at IS NULL;
