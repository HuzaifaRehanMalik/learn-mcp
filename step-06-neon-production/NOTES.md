https://learn-mcp-step-06.huzaifarehan-dev.workers.dev/mcp

# Step 06 notes: Production data tools on Neon (Hyperdrive, writes and row-level security)

The step 5 sales server, made ready for paying customers. The Worker now reaches Neon only through **Cloudflare Hyperdrive**, as a **least-privilege role**. It has tools that **page** and **summarize**, a **write tool** that runs in one transaction, and **row-level security (RLS)** so the database itself keeps each company's rows apart, even if one of my queries has a bug.

| Piece | Where | What it does |
|---|---|---|
| Hyperdrive (`HYPERDRIVE` binding) | `wrangler.jsonc` | Pools connections to the Neon `step-06` branch, as `sales_connector`, with query caching **off**. |
| `forTenant()` | `src/db.ts` | The only way a tool reaches Postgres: one transaction, `set_config('app.tenant_id', $1, true)`, the tool's queries, then commit. |
| `005_connector_role_and_rls.sql` | `db/migrations/` | The connector role, its grants, no TRUNCATE, no function execution, and forced RLS on every company table. |
| New tools | `src/sales.ts` | `list_orders`, `get_sales_summary` and `create_order`, next to the step 5 tools. |
| Tests | `test/` | 47 tests. `matrix.test.ts` holds the data matrix, the planted bugs and the query check. `security.test.ts` checks the roles and the gaps. |

## Branches and roles

- **Neon branches:** `step-06` (production, created from `step-05`), `step-06-dev` (my local runs) and `step-06-test` (owned by `npm test`). An experiment never touches what the live server reads.
- **Two roles:**
  - The **owner** (`neondb_owner`) runs migrations and the seed script. Its connection string lives only in the git-ignored `.dev.vars`.
  - The **connector** (`sales_connector`) is all the Worker has. It can `SELECT/INSERT/UPDATE/DELETE` business rows but can't create, alter or drop anything, and it has **NOBYPASSRLS**.
- **Why the role is made in SQL, not the Neon console:** roles made in the console or API join `neon_superuser` and get `BYPASSRLS`, which skips every policy. `neondb_owner` itself has `rolbypassrls = true` (I checked). `security.test.ts` fails if the connector, or any role it inherits from, can bypass RLS.

## What Hyperdrive changes

A Worker can't keep a database connection between requests. Without a pool, every tool call opens a new TCP + TLS + Postgres login to Neon (around 50 to 100 ms) and holds one of Neon's limited connections. Hyperdrive keeps warm connections next to the database and hands one out per request. So `new Client()` in `forTenant()` is cheap, and many short tool calls don't run Neon out of connections.

**Query caching is off** (`--caching-disabled`). Hyperdrive's cache keys on the query text and parameters. It can't see the company set in the transaction by `set_config`, so two companies running the same `SELECT` could get each other's cached rows.

## The tools

- **`list_orders`**: filters (date range, customer, product), 20 orders per page by default (50 max), and **keyset pagination**. The cursor is the `(order_date, order_id)` of the last row, and the next page is `WHERE (date, id) < cursor`. Unlike `OFFSET`, a new order between pages can't repeat or skip rows. Each page also says how many orders match and their total revenue, so the model rarely needs every page.
- **`get_sales_summary`**: totals by month, product or customer, plus the grand total. A year of sales fits in a dozen lines. It reuses the `REVENUE`, `LINES` and `IN_RANGE` SQL behind `answer_business_question`.
- **`create_order`**: strict Zod validation (real email, 1 to 20 lines, quantity 1 to 1000, real date, each product once). The order row and its `order_items` are inserted in **one transaction**, so all are saved or none. `unit_price` copies the product's current `list_price`, as designed in step 5. An advisory lock per company stops two orders at once from getting the same `SO-` number. Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`. Every failure is a recoverable error that says what to fix.

## Row-level security

On every table with an `org_id` (the five 3NF tables and the five `staging` tables):

```sql
ALTER TABLE t ENABLE ROW LEVEL SECURITY;
ALTER TABLE t FORCE ROW LEVEL SECURITY;   -- applies to the owner too
CREATE POLICY tenant_isolation ON t
  USING      (org_id = current_setting('app.tenant_id', true))   -- rows I may see, update, delete
  WITH CHECK (org_id = current_setting('app.tenant_id', true));  -- rows I may write
```

- **Fails closed:** with no company set, `current_setting(..., true)` is NULL (or `''`), `org_id = NULL` is never true, and a query sees nothing.
- **For all roles:** the policy has no `TO` clause. So `db/seed.mjs` sets the company the same way. It reads the demo rows as `demo` into temp tables, then writes them as the new company.
- **Per transaction, never per session (lesson 19.9):** `set_config(..., true)` ends with the transaction. A plain `SET` would stay on the pooled connection, and the next company's request could run with it.
- The company comes **only from the verified token** (`index.ts`), never from a tool argument. The tools also keep their own `WHERE org_id = $1`, as a second guard.

## The gaps RLS doesn't cover (lesson 19.10), and what closes each

| Gap | How it is closed |
|---|---|
| A key that doesn't include the company | Every primary and foreign key starts with `org_id` (step 5), so a row can't point at another company's row. |
| Error messages that reveal other companies' rows | "Not found" is identical for a missing customer and another company's customer (RLS hides it, so the tool can't tell). A test checks this. |
| A role that skips RLS | The connector has NOBYPASSRLS. The owner's string never reaches the Worker. |
| `SECURITY DEFINER` functions, plain views, materialized views | None exist. `EXECUTE` on functions is revoked from PUBLIC (also for future ones). A test fails if the connector can reach one. |
| `TRUNCATE` (RLS doesn't apply to it) | Revoked from PUBLIC and the owner on every table. A test checks both roles. |
| Caches | Hyperdrive query caching is off. |
| Logs | Tools log only the tool name and Postgres's error code (`logDbError`), never rows or a pg error's detail, which can contain values. |

## The data matrix and which check catches which bug

`test/matrix.test.ts` acts as company `matrix-co` against **every table** with an `org_id`. For each table it checks five things:

1. RLS is enabled and forced, with a policy.
2. With no company set, a query sees nothing.
3. As `matrix-co`, no other company's row can be read.
4. As `matrix-co`, no other company's row can be updated or deleted.
5. Writing a copy of a `matrix-co` row labelled as `demo` is refused by RLS itself (error 42501).

It then calls **every tool** with every option, and fails if any answer contains a `demo` order id or customer email.

| Planted bug | Caught by | Why |
|---|---|---|
| 1. A policy with `WITH CHECK (true)` | **Data matrix** (write check) | The `demo` copy is no longer refused by RLS. (A policy with no `WITH CHECK` at all would not leak: Postgres then checks new rows with `USING`.) |
| 2. A query outside `forTenant`, on a pooled connection where an earlier request left `demo` set with session-long `SET` semantics | **Data matrix** (read checks) | The query sees `demo`'s rows, with "no company" and as `matrix-co`. |
| 3. A tool query with no `WHERE org_id = $1` | **Not the matrix**: it stays clean, because RLS still filters the query. Caught by the **query check** | The query check runs every tool as the owner, which **bypasses RLS**, so only each query's own `org_id` filter keeps companies apart. The planted tool then shows `demo`'s order ids. |

Each planted bug is added by the test itself and removed afterwards, and the test checks that the matrix is clean again. Lesson: RLS hides the third bug instead of reporting it. It's harmless while RLS is on, but it's a leak waiting for the day a policy is wrong or a role bypasses. Only a check of the queries themselves finds it.

## How I confirmed requests go through Hyperdrive

- `wrangler.jsonc` has no connection string, and there is no `DATABASE_URL` secret: Hyperdrive is the only path.
- After a few tool calls, the Cloudflare dashboard shows queries and connections under **Hyperdrive > learn-mcp-step-06 > Metrics**.
- In the Neon SQL editor (branch `step-06`), during a call:
  `SELECT usename, client_addr, state FROM pg_stat_activity WHERE usename = 'sales_connector';`
  shows connections from Cloudflare addresses, logged in as the connector.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B

## Reflection

- **What I learned:** a `WHERE org_id = $1` in my code is only one guard. With forced row-level security, `set_config(..., true)` per transaction and a connector role without BYPASSRLS, the database itself keeps companies apart, and Hyperdrive keeps those many short connections cheap.
- **What was hard and how I got past it:** running the tests against Neon. They timed out because every check opens its own connection, and my first database password paste failed. I raised the test timeouts and made the setup script check the password before changing anything.
- **What I will learn next on my own:** the multi-tenancy of step 7, and how to read `EXPLAIN` plans to see whether the RLS policy and my `org_id` indexes keep the queries fast.
