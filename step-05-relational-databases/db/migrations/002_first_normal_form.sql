-- 002: first normal form (1NF). Rule: each cell holds one value, and there are no repeating groups.
-- staging.flat_sales breaks it in product_name, category, unit_price and quantity: a few rows hold
-- "A; B" lists, so "how many Gel Pens did we sell?" can't be answered with SUM(quantity).
-- Fix: split every list into its own row (one row per product per order) and give each column a real type.
CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_id       text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  -- One product appears once per order, so (company, order, product) identifies a row.
  PRIMARY KEY (org_id, order_id, product_name)
);

-- unnest() with four arrays walks them side by side: the 1st product goes with the 1st price and quantity.
INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(x.product), trim(x.category), trim(x.price)::numeric, trim(x.qty)::integer
FROM staging.flat_sales f,
     unnest(string_to_array(f.product_name, ';'),
            string_to_array(f.category, ';'),
            string_to_array(f.unit_price, ';'),
            string_to_array(f.quantity, ';')) AS x(product, category, price, qty);
