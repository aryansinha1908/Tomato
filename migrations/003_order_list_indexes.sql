-- Restaurants and riders list their own orders, newest first (GET /api/orders).
-- Customers already have orders_customer_recent.
CREATE INDEX orders_restaurant_recent ON orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_rider_recent      ON orders (rider_id, placed_at DESC) WHERE rider_id IS NOT NULL;
