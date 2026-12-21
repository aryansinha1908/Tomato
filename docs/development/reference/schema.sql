-- Tomato Live: PostgreSQL schema.
-- Money is an integer in one unit everywhere (total, unit_price, payment amount).

CREATE TYPE user_role    AS ENUM ('customer', 'restaurant', 'rider', 'admin');
CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
CREATE TYPE offer_status AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED');

-- One id per actor. JWT.sub = users.id = riders.id = restaurants.id.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          user_role NOT NULL,
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id),
  lat          double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng          double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  name          text NOT NULL,
  price         int  NOT NULL CHECK (price >= 0),
  available     boolean NOT NULL DEFAULT true
);
CREATE INDEX menu_items_restaurant ON menu_items (restaurant_id);

-- slots_used = undelivered orders the rider holds + offers waiting for their answer.
-- The CHECK makes going over capacity impossible, whatever the application does.
CREATE TABLE riders (
  id         uuid PRIMARY KEY REFERENCES users(id),
  capacity   int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  slots_used int NOT NULL DEFAULT 0,
  CONSTRAINT rider_within_capacity CHECK (slots_used BETWEEN 0 AND capacity)
);

CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants(id),
  rider_id        uuid REFERENCES riders(id),          -- one column, so at most one rider
  status          order_status NOT NULL DEFAULT 'PLACED',
  total           int NOT NULL CHECK (total >= 0),
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,                       -- same key + different body => 409
  promised_at     timestamptz,                         -- first ETA shown; "late" is measured from it
  placed_at       timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CONSTRAINT paid_before_accept CHECK (status IN ('PLACED', 'CANCELLED') OR paid_at IS NOT NULL),
  CONSTRAINT rider_before_pickup CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
-- The sweeper's "READY but nobody has it" query stays tiny whatever the table size.
CREATE INDEX orders_waiting_for_rider ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_customer_recent   ON orders (customer_id, placed_at DESC);

CREATE TABLE order_items (
  order_id     uuid NOT NULL REFERENCES orders(id),
  menu_item_id uuid NOT NULL REFERENCES menu_items(id),
  name         text NOT NULL,                          -- copied, so menu edits don't rewrite history
  unit_price   int  NOT NULL,
  qty          int  NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, menu_item_id)
);

-- Append-only history: feeds the AI tools and the delay classifier.
CREATE TABLE order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,                            -- STATUS_CHANGED, OFFER_SENT, OFFER_EXPIRED, ...
  data       jsonb NOT NULL DEFAULT '{}',
  actor_id   uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order ON order_events (order_id, id);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       offer_status NOT NULL DEFAULT 'PENDING',
  distance_m   int,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order, and at most one accepted offer per order, ever.
CREATE UNIQUE INDEX offers_one_pending  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON offers (rider_id)   WHERE status = 'PENDING';
CREATE INDEX offers_expiry        ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_order         ON offers (order_id);

-- The provider's event id is the primary key, so a replayed event cannot be applied twice.
CREATE TABLE payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid NOT NULL REFERENCES orders(id),
  amount      int NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
