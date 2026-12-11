-- Part 4: the three anomalies of the flat spreadsheet, shown on staging.flat_sales.
-- Paste into the Neon SQL editor on the dev branch. Writes run inside BEGIN ... ROLLBACK, so nothing is kept.

-- 1) UPDATE anomaly: a fact stored on many rows gets changed on only some of them.
--    Ayesha moved, someone fixed half her rows, and now the sheet says she lives in two cities.
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_email = 'ayesha@karachifoods.pk'
GROUP BY 1, 2;

--    And a rename has to touch every row that mentions the product, or the two spellings drift apart:
BEGIN;
UPDATE staging.flat_sales SET product_name = 'Gel Pen (Blue)'
WHERE org_id = 'demo' AND product_name = 'Gel Pen Blue' AND order_date < DATE '2026-06-01';
SELECT product_name, count(*) FROM staging.flat_sales
WHERE org_id = 'demo' AND product_name LIKE 'Gel Pen%' GROUP BY 1; -- two names for one product
ROLLBACK;

-- 2) INSERT anomaly: you can't record a fact until an unrelated fact exists.
--    A new product (or a new customer) can only enter the sheet as part of an order line, so this
--    insert has to invent an order, a customer and a quantity just to say "we now sell Desk Organizers".
BEGIN;
INSERT INTO staging.flat_sales
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES ('demo', 'NONE', CURRENT_DATE, '?', '?', '?', 'Desk Organizer', 'Desk', '14.30', '0');
SELECT count(*) AS orders_now_including_a_fake_one FROM (SELECT DISTINCT order_id FROM staging.flat_sales WHERE org_id = 'demo') o;
ROLLBACK;

-- 3) DELETE anomaly: deleting one fact deletes another one you wanted to keep.
--    Kamran's orders get cancelled; deleting his rows also deletes the only record of his email and city.
BEGIN;
DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND customer_name = 'Kamran Shah';
SELECT count(*) AS rows_that_still_know_kamrans_email
FROM staging.flat_sales WHERE org_id = 'demo' AND customer_email = 'kamran@shahsupplies.pk'; -- 0
ROLLBACK;

-- Bonus, the 1NF problem: these rows hold several values in one cell, so SUM(quantity::int) fails on them.
SELECT order_id, product_name, quantity FROM staging.flat_sales
WHERE org_id = 'demo' AND quantity LIKE '%;%';
