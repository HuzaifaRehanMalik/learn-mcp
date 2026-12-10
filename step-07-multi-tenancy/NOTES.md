https://learn-mcp-step-07.huzaifarehan-dev.workers.dev/mcp

# Step 07 notes: Multi-tenant MCP server

The Step 06 sales server, now multi-tenant by design. One deployment serves many companies. Most share tables kept apart by row-level security. An "enterprise" company gets its own Neon database. The company always comes from the verified token. The full decision record and the test results are in [TENANCY.md](./TENANCY.md).

| Piece | Where | What it does |
|---|---|---|
| Tenant module | `src/tenant.ts` | `resolveTenant()` builds `{ orgId, userId, role, tier, dbBinding, requestId }` once per request. It re-checks membership and role in D1. `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` and `checkEnvelope()` are for every later step. |
| Tenant router | `src/db.ts` (`databaseFor`) | Shared tier: `HYPERDRIVE`. Dedicated tier: the company's own binding (`HYPERDRIVE_ENTERPRISE`). It fails closed if the binding is missing. |
| Tiers | `migrations/0002_tenants.sql` (D1) | `tenants(org_id, tier, db_binding)`. If a company has no row, it is shared. |
| Settings | `db/migrations/006_company_settings.sql` | `company_settings`, with RLS enabled and forced. It is cached in KV under `org:<orgId>:settings`. |
| Company tools | `src/company.ts` | `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin) and `remove_member` (admin, destructive). |
| Guessable-id tool | `src/sales.ts` | `get_order`, so the cross-tenant suite can try guessed ids. |
| Invitations | `src/pages.ts` (`/accept-invitation`) | Sign in with the invited email, then accept. |
| Every tenant database | `db/migrate-all.mjs` (`npm run db:migrate:all`) | Runs the same migrations on `neondb` and `enterprise`. |
| Proof | `test/tenancy/cross-tenant.test.ts`, `test/tenant.test.ts` | Company A against company B, through every tool, the router, KV, roles and removal. |

## Neon layout

- Branch `step-07` (production, created from `step-06`) holds two databases. `neondb` is the shared tier. `enterprise` is the dedicated tier.
- Branch `step-07-test` has the same two databases, and `npm test` owns it.
- I used a second **database** on the same branch, not another branch or project. It is still "a database per tenant" (its own catalog, its own Hyperdrive config), and it keeps me inside the free plan's branch limit.

## Results

- Tests: TODO (paste the `Tests  N passed` line from the setup script)
- Which database each company reached: TODO (Cloudflare dashboard, Hyperdrive, Metrics for `learn-mcp-step-07` and `learn-mcp-step-07-enterprise`)

## Practice

Practice: TODO (15 questions, without AI, before opening the answers)

Score: TODO / 15

## Reflection

- What I learned: TODO
- What was hard and how I got past it: TODO
- What I will learn next on my own: TODO
