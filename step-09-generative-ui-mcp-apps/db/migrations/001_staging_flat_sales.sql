-- 001: the messy spreadsheet, loaded as-is.
-- One row per order line. Every row repeats the customer's name, email and city and the product's
-- name, category and price, exactly like the export Stockroom's customer sends. quantity and unit_price
-- are text because a few rows hold several values in one cell ("2; 1"), which a number column can't.
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  line_no        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- only the spreadsheet's row number
  org_id         text NOT NULL,                                     -- which company's export this row came from
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL, -- sometimes "A; B" (several products in one cell)
  category       text NOT NULL, -- sometimes "X; Y"
  unit_price     text NOT NULL, -- sometimes "4.50; 12.00"
  quantity       text NOT NULL  -- sometimes "2; 1"
);

-- A year of sales (Dec 2025 to Nov 2026) for the demo company: 240 orders of 1 to 3 lines each.
-- The numbers are made with simple formulas so every database built from this file gets the same rows.
WITH customers(n, name, email, city) AS (
  VALUES
    (0, 'Ayesha Khan',   'ayesha@karachifoods.pk',  'Lahore'),
    (1, 'Bilal Ahmed',   'bilal@ahmedtraders.pk',   'Karachi'),
    (2, 'Sara Malik',    'sara@malikstationers.pk', 'Islamabad'),
    (3, 'Omar Farooq',   'omar@farooqschool.edu.pk','Faisalabad'),
    (4, 'Hina Raza',     'hina@razaoffice.pk',      'Karachi'),
    (5, 'Usman Tariq',   'usman@tariqprint.pk',     'Multan'),
    (6, 'Zainab Ali',    'zainab@alidesigns.pk',    'Lahore'),
    (7, 'Kamran Shah',   'kamran@shahsupplies.pk',  'Peshawar')
),
products(n, name, category, price) AS (
  VALUES
    (0, 'Notebook A5',        'Paper',      3.50),
    (1, 'Printer Paper A4',   'Paper',      6.00),
    (2, 'Sticky Notes',       'Paper',      2.25),
    (3, 'Gel Pen Blue',       'Writing',    1.20),
    (4, 'Highlighter Set',    'Writing',    4.50),
    (5, 'Fountain Pen',       'Writing',   18.00),
    (6, 'Stapler',            'Desk',       9.75),
    (7, 'Desk Lamp',          'Desk',      24.00),
    (8, 'Calculator',         'Electronics',15.50),
    (9, 'USB Flash Drive 64GB','Electronics',12.00)
),
orders AS (
  SELECT n,
         'SO-' || (1000 + n)                              AS order_id,
         DATE '2025-12-01' + ((n - 1) * 365 / 240)        AS order_date,
         (n * 7) % 8                                      AS customer_n
  FROM generate_series(1, 240) AS n
),
lines AS (
  SELECT o.*, l AS line, (o.n * 3 + l * 3) % 10 AS product_n, ((o.n + l) % 4) + 1 AS qty
  FROM orders o, generate_series(1, (o.n % 3) + 1) AS l
)
INSERT INTO staging.flat_sales
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
SELECT 'demo', li.order_id, li.order_date, c.name, c.email,
       -- Ayesha moved from Lahore to Islamabad, but someone fixed only some of her rows (an update anomaly).
       CASE WHEN c.n = 0 AND li.order_date >= DATE '2026-06-01' AND (li.n / 8) % 2 = 0 THEN 'Islamabad' ELSE c.city END,
       p.name, p.category,
       -- Prices went up 10% on 1 June 2026. Old orders keep the price they were sold at.
       to_char(CASE WHEN li.order_date >= DATE '2026-06-01' THEN round(p.price * 1.10, 2) ELSE p.price END, 'FM9990.00'),
       li.qty::text
FROM lines li
JOIN customers c ON c.n = li.customer_n
JOIN products  p ON p.n = li.product_n;

-- Three rows typed the way people really type spreadsheets: several products crammed into one cell.
INSERT INTO staging.flat_sales
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES
  ('demo', 'SO-1241', DATE '2026-11-27', 'Bilal Ahmed', 'bilal@ahmedtraders.pk', 'Karachi',
   'Gel Pen Blue; Highlighter Set', 'Writing; Writing', '1.32; 4.95', '10; 2'),
  ('demo', 'SO-1242', DATE '2026-11-28', 'Sara Malik', 'sara@malikstationers.pk', 'Islamabad',
   'Notebook A5; Sticky Notes; Stapler', 'Paper; Paper; Desk', '3.85; 2.48; 10.73', '5; 4; 1'),
  ('demo', 'SO-1243', DATE '2026-11-29', 'Ayesha Khan', 'ayesha@karachifoods.pk', 'Islamabad',
   'Calculator; USB Flash Drive 64GB', 'Electronics; Electronics', '17.05; 13.20', '1; 2');
