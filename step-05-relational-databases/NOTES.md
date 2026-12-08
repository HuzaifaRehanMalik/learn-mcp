https://learn-mcp-step-05.huzaifarehan-dev.workers.dev/mcp

# Step 05 notes: Relational databases and normal forms with Neon

The step 4 server (Better Auth + D1 sign-in, companies and roles) now has a real business database behind it. Sign-in stays in D1. The KV notes tools are gone; in their place is a normalized sales database on **Neon Postgres**, and three read-only tools that let Claude and ChatGPT explore it.

| Piece | Where | What it does |
|---|---|---|
| D1 (`DB`) | `migrations/0001_better_auth.sql` | Sign-in only: users, sessions, companies, members, OAuth clients and tokens. |
| Neon Postgres (`DATABASE_URL` secret) | `db/migrations/*.sql` | The sales data: the flat spreadsheet in `staging`, the 3NF tables in `public`. |
| `src/db.ts` | | One fixed, parameterized query per call with `pg`, with an error listener on every client. |
| `src/sales.ts` | | The tools: `describe_schema`, `answer_business_question`, `compare_designs`, plus `list_company_members` from step 4. |
| `db/migrate.mjs` | `npm run db:migrate` | Applies `db/migrations/NNN_*.sql` once each, in order, each in its own transaction, and records them in `schema_migrations`. |
| `db/seed.mjs` | `npm run db:seed -- <orgId>` | Copies the demo company's sales into my own company so my signed-in account sees data. |
| `db/anomalies.sql` | Neon SQL editor | The update, insert and delete anomalies, shown with queries (writes are rolled back). |

## Neon branches

One Neon project, `learn-mcp`, with a branch per purpose:

- `step-05`: what the deployed Worker reads. Later steps branch from it, so a step 6 migration never breaks step 5 while it is graded.
- `step-05-dev`: my playground for trying migrations and queries.
- `step-05-test`: owned by the test run. `npm test` migrates it and runs every tool against it. No mocks: a mock can't catch a wrong SQL statement.

## Why `pg` and a migration runner in the project

- `pg` (node-postgres) is the driver Neon recommends for Workers together with Hyperdrive (step 6). It speaks the normal Postgres wire protocol over a TCP socket, which Workers support with `nodejs_compat`. For now each tool call opens one connection and closes it; Hyperdrive will pool them in step 6.
- The runner is 50 lines in `db/migrate.mjs`. Every database (dev, test, step-05, the next step's branch) gets the same files applied once, in order, so they all end up the same. A failed file rolls back completely.

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing: `customers` holds customers. A **row** is one of them: Ayesha Khan. A **column** is one fact about each: `city`.
- A **primary key** identifies one row. In `customers` it is `(org_id, customer_id)`: the company plus a number inside that company.
- A **foreign key** points at a row in another table. `orders (org_id, customer_id)` points at `customers (org_id, customer_id)`, so an order can't name a customer that doesn't exist.
- **One-to-many:** one customer has many orders. **Many-to-many:** an order has many products and a product is in many orders, so `order_items` sits between them.
- Every key starts with `org_id`, so a foreign key can only match a row of the **same** company. No row can point at another company's row, even by mistake.

## The flat spreadsheet and its anomalies (`001_staging_flat_sales.sql`)

`staging.flat_sales` is Stockroom's export as-is: 483 rows, one per order line, Dec 2025 to Nov 2026, each repeating the customer's name, email and city and the product's name, category and price. Three rows cram several products into one cell (`"Notebook A5; Sticky Notes; Stapler"`, quantity `"5; 4; 1"`).

What `db/anomalies.sql` showed:

- **Update anomaly.** Ayesha moved from Lahore to Islamabad and someone fixed only some rows: 44 rows say Lahore, 17 say Islamabad. Renaming "Gel Pen Blue" on old rows only leaves two names for one product (24 rows each).
- **Insert anomaly.** We can't add "Desk Organizer" to the catalog until someone buys one. The only way in is a fake order line, which makes the order count go from 243 to 244.
- **Delete anomaly.** Deleting Kamran's cancelled orders (60 rows) deletes the only record of his email and city: 0 rows left that know them.

## Normalizing, one form at a time

### 1NF (`002_first_normal_form.sql`)

- **Rule:** each cell holds one value, and there are no repeating groups.
- **Broken by:** `product_name`, `category`, `unit_price` and `quantity` on the three "A; B" rows. `SUM(quantity)` can't read `"10; 2"`.
- **Fix:** `staging.sales_1nf` splits every list into its own row with `unnest()` (483 rows become 487) and gives each column a real type (`numeric`, `integer`). Key: `(org_id, order_id, product_name)`.

### 2NF (`003_second_normal_form.sql`)

- **Rule:** with a composite key, every other column depends on the **whole** key.
- **Broken by:** `order_date`, `customer_name`, `customer_email`, `customer_city` depend only on the order (part of the key), and `category` only on the product (the other part). Only `quantity` and `unit_price` need both.
- **Fix:** `staging.orders_2nf` (one row per order), `staging.products_2nf` (one row per product) and `staging.order_lines_2nf` (order + product, quantity, price). The `DISTINCT` + primary key in the migration proves the claim: if one order had two dates, the insert would fail.

### 3NF (`004_third_normal_form.sql`)

- **Rule:** no column depends on another non-key column.
- **Broken by:** in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order: `order_id → customer_email → customer_city`. That chain is exactly why Ayesha could have two cities.
- **Fix:** `customers` gets its own table and an order points at it by key. Categories get their own table too, so a category is one row we can rename in one place and can exist before any product uses it. Ayesha's two cities become one: we keep the city on her most recent order (Islamabad).
- The final tables: `customers`, `categories`, `products`, `orders`, `order_items`, each with `org_id` in every key, plus `NOT NULL`, `CHECK` (positive quantity, non-negative prices, an email with an `@`) and `UNIQUE` (one email per customer, one name per product and category, inside a company).
- The insert anomaly is gone: the migration adds "Desk Organizer" to the catalog with no sale, and `products_never_sold` finds it.

### The copy we keep on purpose

`order_items.unit_price` repeats a price the product already has, which breaks 3NF on purpose. Prices went up 10% on 1 June 2026. If an old order looked up today's `products.list_price`, every old invoice would change. So `list_price` is today's catalog price, and `unit_price` is what that customer actually paid, frozen at the time of sale.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        int customer_id PK
        text name
        text email UK
        text city
    }
    categories {
        text org_id PK
        int category_id PK
        text name UK
    }
    products {
        text org_id PK
        int product_id PK
        int category_id FK
        text name UK
        numeric list_price
    }
    orders {
        text org_id PK
        text order_id PK
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        text order_id PK
        int product_id PK
        int quantity
        numeric unit_price "copy on purpose"
    }
```

## The tools

All three are read-only (`readOnlyHint: true`) and scoped to the company in the signed-in user's token. The model never sends SQL: it picks a name from an enum, and the server runs SQL I wrote, with the company, dates and limit passed as parameters (`$1`, `$2`, ...), never pasted into the string.

- `describe_schema`: each table's purpose, columns and keys. No sample rows, so the answer stays small.
- `answer_business_question`: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `orders_per_customer`, `products_never_sold`, `sale_price_vs_list_price`, `largest_orders`, with optional `from`, `to` and `limit`.
- `compare_designs`: `revenue_by_city`, `customer_cities` or `product_prices`, run against `staging.flat_sales` and the normalized tables, with the anomalies listed.

The demo company has 243 orders worth 12,938.77. Top product: Desk Lamp (3,628.80). Best customer in November 2026: Sara Malik (244.56).

## Tests

`npm test` (24 tests) runs against the `step-05-test` Neon branch: every one of the ten questions, monthly revenue checked against a total computed a different way, date filters and limits, an unknown question rejected, another company seeing no rows, Ayesha's two cities, the 401 and forged-token checks, and the admin-only members tool.

## Prompts to try in Claude and ChatGPT

1. "Explain how my sales database is designed. Which tables are there, and how are they linked?"
2. "What was our revenue each month, and which month was best?"
3. "Who bought the most last month?" (November 2026)
4. "Which products have never sold?"
5. "Why did the old spreadsheet give Ayesha Khan two different cities?"

## Practice questions

Practice: TODO (answer the ten questions in the README on your own first)

## Reflection

- What I learned: TODO
- What was hard and how I got past it: TODO
- What I will learn next on my own: TODO
