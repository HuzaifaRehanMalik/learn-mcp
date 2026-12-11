# TENANCY.md: how this server keeps companies apart

Decision record for Step 07. Status: **accepted**. Date: 2026-12-10.

## Context

One deployment (`learn-mcp-step-07`) serves many companies. Most of them are small distributors. A few big customers may demand their data in a database of their own, for compliance or to escape noisy neighbours. The model can be steered by any text it reads. So the company must come from the verified token, never from what the model sends, and every store, key and message must carry the company.

## The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per company | **Silo**: a database (or Neon project) per company |
|---|---|---|---|
| **Isolation** | Logical. Postgres RLS filters every row by `org_id`. One bad policy affects everyone, so tests must prove it. | Better. Separate tables per company, but the same database, roles and connection pool. A wrong `search_path` leaks. | Strongest. Nothing is shared but the code. A bug in one company's query can't reach another's data. |
| **Cost** | Lowest. One database and one compute for everyone. | Low, but the catalog grows with every company (tables × companies). | Highest. One database each, plus a Hyperdrive config each. Neon's scale-to-zero helps, but every silo can wake up. |
| **Migrations** | Run once. | Run once per schema. A failure halfway leaves schemas on different versions. | Run once per database (`npm run db:migrate:all`). Same risk as bridge, on more machines. |
| **Noisy neighbours** | Real. One company's heavy report slows the rest. Needs per-company limits. | Same database, so the same problem. | Solved. Each silo has its own compute. |
| **Backups / restore** | Restoring one company means a careful `WHERE org_id = ...` copy out of a point-in-time branch. | Restore one schema. | Restore one database. Simple. |
| **Compliance** | Hard to promise "your data is in its own database". | Easier to explain, but still shared hardware. | Easy: "your data has its own database, region and keys". |
| **Onboarding** | Instant: a new company is just a new `org_id`. | Create a schema and run the migrations. | Create a database, a Hyperdrive config, a binding and a deploy. |

## Decision

- **Shared tier (default): pool.** Every new company lands here. Rows carry `org_id`, RLS is enabled **and forced** on every company table, and the company is set per transaction with `set_config('app.tenant_id', $1, true)` (from Step 6).
- **Dedicated tier ("enterprise"): silo.** A company that pays for it, or must comply, gets its own Neon database (`enterprise` on branch `step-07`) behind its own Hyperdrive config, with binding `HYPERDRIVE_ENTERPRISE`. It gets **the same migrations and the same RLS**, so the database is defence in depth, not a replacement for the policies.
- **No bridge tier.** It costs almost as much effort as a silo and gives less isolation.

The tier lives in D1, in the `tenants` table (`org_id`, `tier`, `db_binding`). D1 holds it because the router must know the tier *before* it can pick a Postgres database. If a company has no row, it is on the shared tier. Only the operator moves a company to the dedicated tier, with `setup-step07.ps1 -SeedOrg <id> -Enterprise` or a `wrangler d1 execute`. No tool can do it.

## Where the tenant comes from

1. `requireMcpAuth` verifies the token's signature, issuer, audience and expiry.
2. The company is the token's `https://learn-mcp.dev/org_id` claim, chosen by the user on the company picker when they connected. **A token speaks for one company for its whole life.** There is no switch-company tool.
3. `resolveTenant()` in `src/tenant.ts` runs **one D1 query per request**. It checks that this user is still a member of that company, reads their *current* role, and reads the company's tier. If there is no member row, the request gets a 403. So a removed member, or a demoted admin, is caught on the very next call, even though their token has not expired yet (book lesson 18.14).
4. The resulting `TenantContext { orgId, userId, role, tier, dbBinding, requestId }` is the only thing tools get. No tool, resource or prompt takes an `org_id` or `user_id` as input. A test checks every tool's input schema for this.

## Every place this server touches company data

| Place | How it gets the tenant |
|---|---|
| All Postgres tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order`, `get_company_settings`, `update_company_settings`) | `forTenant(env, ctx, fn)`. The **tenant router** `databaseFor()` picks the database from `ctx.tier`/`ctx.dbBinding`, then sets `app.tenant_id` for one transaction. Queries also say `WHERE org_id = $1`, as a second guard. |
| D1 tools (`list_company_members`, `list_my_companies`, `invite_member`, `remove_member`) | They bind `ctx.orgId` and `ctx.userId` from the context, never from arguments. |
| KV cache | Keys come only from `tenantKey(ctx, ...)`, which gives `org:<orgId>:settings`. It throws on an empty part or a `:` part, so no key can escape its own prefix. |
| Logs | `logDbError` logs only the tool name and Postgres error code, never row values. |
| Later background work (steps 11 to 16) | `TenantEnvelope { orgId, userId, requestId }` travels with every message, and `checkEnvelope()` re-runs `resolveTenant()` before acting. |
| Durable Objects (step 11) | `userState(env, ctx)` opens the object named `tenantObjectName(ctx, "user", ctx.userId)` = `org:<orgId>:user:<userId>`. Both parts come from the verified token, so a user never reaches another user's draft or call count, and the same user id in two companies gets two objects. A test proves it. |
| Queues (step 12) | Every `order-imports` message carries `TenantEnvelope { orgId, userId, requestId }`. The consumer runs `checkEnvelope()` first: a removed member (or a role that may not import) gets the import marked refused, and nothing more is written. Then it writes only through `forTenant()` with the re-checked context, and only into an import that belongs to that company AND that user. `imports` and `import_rows` have forced RLS like every company table. |
| Workflows (step 13) | Each run's params are the tenant envelope plus two validated dates. The first step re-checks the envelope in D1, every Neon query in every step goes through `forTenant()`, and the run id is also the key of a `sales_reports` row with forced RLS, so `get_report_status` and `approve_report` find only their own company's runs. Right before publishing, the Workflow re-checks that the approver is still an admin and the starter still a member. |
| MCP Tasks (step 14) | A task id is the Workflow run id. `tasks/get`, `tasks/update` and `tasks/cancel` first look the run up in `sales_reports` for the caller's company (forced RLS + `org_id = $1`), so another company's task id is "not found" and its Workflow is never touched. `tasks/update` also needs the same user who started it, and the Workflow re-checks that this user is still a member when the answer arrives; if not, the task is cancelled with the reason. |
| Events (step 15) | Every `order-events` message carries the tenant envelope. The consumer writes the event only into the envelope's company, and only for an order that really exists in that company (RLS + `org_id = $1`), so a forged message records nothing. `events/poll` and `list_recent_events` read `events` for the caller's company only (forced RLS), so one company never receives another's events; per-user subscription state lives in the user's own `UserState` object (`org:<orgId>:user:<userId>`). |
| Resources and prompts | This server has none yet. When they come, they get `ctx` the same way tools do. |

## Company life

- **Create:** signing up creates a personal company where you are admin (Step 4 hook). It is on the shared tier.
- **Invite:** `invite_member` (admin only). The organization plugin's endpoints need a signed-in *browser session*, not the connector's OAuth token, so the tool checks the admin role itself and writes the invitation through Better Auth's database adapter. It returns a link to `/accept-invitation?id=...`, which the admin sends themselves.
- **Accept:** on `/accept-invitation`, the invitee signs in or signs up, and Better Auth's own `accept-invitation` endpoint checks that the invitation is pending and unexpired and that **the signed-in email matches the invited email**.
- **Work in another company:** `list_my_companies` lists names and roles (never ids) and says to disconnect and reconnect, then pick the other company on the picker.
- **Remove:** `remove_member` (admin only, destructive). It deletes the member row, and the next request from that person is refused by `resolveTenant()`. Admins can't remove themselves.
- **Close a company:** not a tool. It is an operator job: delete the organization in D1, which cascades to members, invitations and the tenants row. Then delete its rows in Postgres as the owner, or for a silo, drop its database and Hyperdrive config.

## Limits (written down on purpose)

1. **Unverified invitation emails.** This server sends no email, so no address is ever verified. With `ALLOW_UNVERIFIED_INVITES = "true"` (in `wrangler.jsonc`), anyone who signs up with the invited address can accept, even if they don't own that inbox. That is fine for a demo. In production, turn it off (Better Auth then requires a verified email) and add an email provider so people can verify.
2. **Membership is re-checked, but the token is not revoked.** A removed person's token still passes signature checks until it expires. It just can't do anything, because `resolveTenant()` refuses it.
3. **The enterprise database also holds the `demo` rows.** Migrations 001 to 004 insert the demo data everywhere. RLS hides them from the enterprise company (a test proves it), but a real silo would skip demo data.
4. **One dedicated binding.** Adding a second dedicated company means another database, another Hyperdrive config, another binding name in `wrangler.jsonc`, a deploy, and its `*_DATABASE_URL` in `db/migrate-all.mjs`.
5. **Optional per-company SSO (README part 6) is not built.**

## Test results

`npm test` runs `test/tenancy/cross-tenant.test.ts` with two companies:

- **A = `demo`**, shared tier.
- **B = `ent-co`**, dedicated tier on the `enterprise` database.

There is also `test/tenant.test.ts` for the helpers and the router.

| Attempt | Result |
|---|---|
| Resolve a company the user isn't a member of | refused (`null`, which is a 403 in the Worker) |
| Any tool with an `org`/`company`/`tenant`/`user` input | none exist |
| Each company's queries reach its own database (`current_database()`) | shared and `enterprise`, as expected |
| A query with its `WHERE` removed (`SELECT DISTINCT org_id FROM orders`) | A sees only `demo`. B sees only `ent-co`, even though `demo` rows sit in B's database. |
| Forced RLS on every company table of the dedicated database | yes |
| A guesses B's order id (`get_order ENT-1`) | "not found" |
| An order id that exists in both databases | each company sees only its own |
| An extra `org_id: "ent-co"` argument | ignored, A's own data |
| `list_orders` / `get_sales_summary` as A | no B values |
| KV: A changes currency | B still sees PKR. Every key starts with `org:<id>:` |
| Member calls `update_company_settings`, `invite_member`, `remove_member` | 403 |
| Admin demoted between calls | 403 on the next call |
| Removed member | refused on the next request, but still works in their other company |
| Admin removes themselves | refused |
| Tenant router, dedicated company with a missing or wrong binding | throws, never falls back to the shared database |

**72 of 72 tests pass** in Claude's sandbox: 7 files, Postgres 16, with the owner role made `BYPASSRLS` like Neon's. On Neon, Claude applied all six migrations to both production databases and checked that all 11 company tables in `enterprise` have forced RLS, and that `sales_connector` sees 0 rows there with no company set.
