-- Eval restaurants have no menu, so test orders carry items with their own name and price.
-- Those rows have no menu_item_id, so a line number becomes the key instead.
-- The API accepts such items only when EVAL_HOOKS_ENABLED=true.
ALTER TABLE order_items DROP CONSTRAINT order_items_pkey;
ALTER TABLE order_items ALTER COLUMN menu_item_id DROP NOT NULL;
ALTER TABLE order_items ADD COLUMN line_no int;
-- Orders that already exist need their numbers before the column can become required.
UPDATE order_items i SET line_no = n.line_no
  FROM (SELECT ctid, row_number() OVER (PARTITION BY order_id ORDER BY menu_item_id) AS line_no FROM order_items) n
 WHERE i.ctid = n.ctid;
ALTER TABLE order_items ALTER COLUMN line_no SET NOT NULL;
ALTER TABLE order_items ADD PRIMARY KEY (order_id, line_no);
