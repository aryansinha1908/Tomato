-- Eval restaurants have no menu, so test orders carry items with their own name and price.
-- Those rows have no menu_item_id, so a line number becomes the key instead.
-- The API accepts such items only when EVAL_HOOKS_ENABLED=true.
ALTER TABLE order_items DROP CONSTRAINT order_items_pkey;
ALTER TABLE order_items ALTER COLUMN menu_item_id DROP NOT NULL;
ALTER TABLE order_items ADD COLUMN line_no int NOT NULL;
ALTER TABLE order_items ADD PRIMARY KEY (order_id, line_no);
