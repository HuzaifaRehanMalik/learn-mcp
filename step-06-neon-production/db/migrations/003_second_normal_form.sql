-- 003: second normal form (2NF). Rule: in a table with a composite key, every other column depends on
-- the WHOLE key, not just part of it.
-- staging.sales_1nf's key is (org_id, order_id, product_name). But:
--   order_date, customer_name, customer_email, customer_city depend only on the order   (part of the key)
--   category                                             depends only on the product (part of the key)
--   quantity, unit_price                                 depend on order AND product (the whole key) -> stay
-- Fix: one table per "part of the key", and the line table keeps only what needs the whole key.
CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_id     text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)     REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- DISTINCT collapses the repeats. If one order had two different dates or customers, the primary key
-- would reject the insert: the migration itself proves the "depends only on the order" claim.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

INSERT INTO staging.products_2nf
SELECT DISTINCT org_id, product_name, category
FROM staging.sales_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, product_name, quantity, unit_price
FROM staging.sales_1nf;
