-- 004: third normal form (3NF). Rule: no column depends on another non-key column, so each fact is
-- stored once, in the table it describes.
-- staging.orders_2nf breaks it: customer_name and customer_city depend on customer_email, which is not
-- the key (order_id -> customer_email -> customer_city). That chain is why Ayesha has two cities.
-- Fix: customers get their own table, and an order points at its customer by key.
-- Categories also become their own table, so a category is one row we can rename in one place and can
-- exist before any product uses it.
-- Every table carries org_id, and every key starts with it, so no row can point at another company's row.

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer NOT NULL,
  name        text    NOT NULL CHECK (name <> ''),
  email       text    NOT NULL CHECK (position('@' IN email) > 1),
  city        text    NOT NULL CHECK (city <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email) -- one customer per email inside a company
);

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       NOT NULL,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (name <> ''),
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0), -- today's catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    text    NOT NULL,
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   text          NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A copy on purpose: the price at the time of sale. It breaks 3NF deliberately (the product already
  -- has a price), because raising list_price tomorrow must not change what this customer paid.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- The tools filter by company and date and join on these columns.
CREATE INDEX orders_by_date       ON orders (org_id, order_date);
CREATE INDEX orders_by_customer   ON orders (org_id, customer_id);
CREATE INDEX order_items_by_product ON order_items (org_id, product_id);

-- Move the data. Ayesha's two cities have to become one: we keep the city on her most recent order.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_email)::integer,
       customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email) org_id, customer_email, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
) latest;

INSERT INTO categories (org_id, category_id, name)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY category)::integer, category
FROM (SELECT DISTINCT org_id, category FROM staging.products_2nf) c;

-- The catalog price is the price of the most recent sale of that product.
INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT p.org_id, row_number() OVER (PARTITION BY p.org_id ORDER BY p.product_name)::integer,
       c.category_id, p.product_name, latest.unit_price
FROM staging.products_2nf p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category
JOIN LATERAL (
  SELECT l.unit_price
  FROM staging.order_lines_2nf l JOIN staging.orders_2nf o USING (org_id, order_id)
  WHERE l.org_id = p.org_id AND l.product_name = p.product_name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT 1
) latest ON true;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;

-- The insert anomaly, fixed: the flat sheet had no row for a product nobody had bought yet.
-- Now the catalog can hold one.
INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT 'demo', (SELECT max(product_id) + 1 FROM products WHERE org_id = 'demo'), category_id, 'Desk Organizer', 14.30
FROM categories WHERE org_id = 'demo' AND name = 'Desk';
