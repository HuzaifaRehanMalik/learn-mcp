# LEARN.md: Step 07, Multi-Tenant MCP Servers (your study note)

This is your personal study guide for Step 07. Each section first says **what the README says** (with its section name), then **explains it simply**, then **points to the code** that does it.

---

## 0. The big picture in one paragraph

**README ("Why this step matters"):** *"Getting tenancy wrong is the most expensive bug an FDE can ship: one company seeing another's orders ends the contract. Getting it right early, with one tenant context and helpers every later feature must use, means Durable Objects, queues, workflows, tasks, events and billing in later steps are multi-tenant from the first line."*

**Simply:** until now the server *worked* for many companies, because Step 06 added `org_id` and RLS. But "which company is this?" was handled ad hoc. Step 07 makes it a **design**:

- one place decides the company (the tenant module)
- one place picks the database (the tenant router)
- one naming rule for anything stored (`org:<orgId>:...`)
- one test suite that attacks the line between companies

Every later step (Durable Objects, queues, workflows, billing) plugs into these.

---

## 1. Tenants, and the three ways to keep their data apart (Outline 1)

**README ("Key concepts"):** *"Isolation model: How tenants' data is kept apart: shared tables with row-level security (pool), a schema per tenant (bridge) or a database per tenant (silo)."*

**Simply:** a **tenant** is a customer company. Think of an apartment building:

| Model | Picture | In Postgres |
|---|---|---|
| **Pool** | Everyone lives in one big hall, and a guard (RLS) checks your badge at every shelf. | One set of tables. Every row has `org_id`. A policy says `org_id = current_setting('app.tenant_id')`. |
| **Bridge** | Same building, but each company has its own room. | One database, a **schema** per company (`acme.orders`, `globex.orders`). |
| **Silo** | Each company has its own house. | A **separate database** (or Neon project) per company. |

**The trade-off in one line:** more isolation costs more money and more migration work.

- Pool is cheap but needs perfect policies.
- Silo is safest but every database must be created, migrated, backed up and paid for.

---

## 2. Choosing a model per kind of customer (Outline 2)

**README ("Alternatives"):** *"Most products use shared tables by default and a dedicated database only for customers who pay or must comply."*

**Simply:** you don't pick one model for everybody. You pick per **tier**:

- **shared tier** (most companies): pool, cheap, instant to onboard.
- **dedicated tier** ("enterprise"): silo, for the big customer whose lawyers say "our data must be in its own database".

**In your code:** `TENANCY.md` is the written decision, which the submission checklist requires. The tier for each company is a row in D1's `tenants` table (`migrations/0002_tenants.sql`).

**Why D1 and not Postgres?** The router has to know the tier *before* it chooses which Postgres database to connect to. It's a chicken-and-egg problem, so the tier lives next to the companies, in D1.

> **FDE angle:** a client will ask "can our data be separate?". The answer is "yes, as an enterprise tier, and here's what it costs". Then show them TENANCY.md.

---

## 3. One tenant context per request (Outline 3)

**README (Build prompt 3):** *"The company comes only from the verified token: the user picks it when they connect, and a token speaks for one company for its whole life. On every request, check that the user is still a member of that company and read their current role from the membership table, so a removed member or a demoted admin loses access on the next call. Membership decides which company's data a call may touch; the role decides what the call may do there."*

**Simply:** there are three sources of truth:

1. **The token** (signed by your auth server) says *who* (`sub`) and *which company* (the `org_id` claim). The model can't forge it.
2. **The member table** (D1) says whether that person is *still* in that company, and with which *role right now*.
3. **The tenants table** says which *tier* the company is on.

`resolveTenant()` combines all three into one object:

```ts
{ orgId, userId, role, tier, dbBinding, requestId }
```

That object is what every tool receives as `who`.

**Why re-check every request?** Tokens live for a while (book lesson 18.14 says up to 10 minutes). Suppose an admin removes Bob at 10:00 and his token expires at 10:08. Without the re-check, Bob could still read orders for 8 minutes. With it, Bob's 10:00:01 request finds no member row and gets a **403**.

**Code to read:**

- `src/tenant.ts`: `resolveTenant()` is one SQL `SELECT ... FROM member LEFT JOIN tenants`.
- `src/index.ts`: inside `requireMcpAuth(...)` it calls `resolveTenant`. A `null` result means 403.
- The rule **"no tool accepts org_id or user_id"** is tested in `cross-tenant.test.ts`. The test reads every tool's input schema and fails if any field looks like `org`, `company`, `tenant` or `user`.

**The helpers** (used from Step 11 on):

- `tenantKey(ctx, "settings")` gives `org:abc123:settings`. It throws if a part is empty or contains `:`, so nobody can sneak in `x:org:other`.
- `tenantObjectName(ctx)` gives `org:abc123:do`. Each company gets one Durable Object.
- `TenantEnvelope { orgId, userId, requestId }` is the "return address" stapled to every background message. `checkEnvelope()` re-runs `resolveTenant()` when the message is handled, because the person may have been removed in the meantime.

---

## 4. A tenant router: shared and dedicated databases (Outline 4)

**README (Build prompt 4):** *"shared-tier companies use the shared Hyperdrive config with the company set for one transaction (as in step 6), and an enterprise company uses its own Hyperdrive config pointing at its own Neon database ... Make sure no tool code knows which tier it is using."*

**Simply:** tools call `forTenant(env, who, fn)` exactly as in Step 06. Inside it, one new function, `databaseFor()`, picks the connection string:

```ts
if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;
// dedicated: the binding named in the tenants table, e.g. HYPERDRIVE_ENTERPRISE
```

**Three safety details:**

1. **It fails closed.** If a dedicated company's binding is missing or misnamed, the router **throws**. It never quietly falls back to the shared database, because that would put an enterprise customer's writes in the shared pool.
2. **The binding name must look like `HYPERDRIVE_*`.** A bad `tenants` row can't point at, say, the D1 binding.
3. **The dedicated database still has RLS.** The same migrations run on both databases (`npm run db:migrate:all`), so the silo is *defence in depth*. One test proves this: the enterprise database also contains the `demo` rows (from migrations 001 to 004), yet the enterprise company still sees only its own.

**Your Neon layout:** branch `step-07` holds two databases, `neondb` (shared) and `enterprise` (dedicated), each behind its own Hyperdrive config. That is still a real "database per tenant": a separate catalog, separate tables and a separate connection string. It avoids Neon's free-plan branch limit.

---

## 5. Per-company settings, limits and sign-in (Outline 5)

**README ("What you will learn"):** *"Give each company its own settings and limits, cached in Workers KV under company-scoped keys."*

**Simply:**

- **Settings** (currency, fiscal-year start month, sign-off threshold) live in Postgres, in `company_settings`, with RLS like every other table. The data matrix from Step 06 noticed the new table immediately and forced me to seed it. That's the matrix doing its job.
- **The cache:** reading Postgres on every call is wasteful, so `get_company_settings` keeps a copy in **Workers KV** for 5 minutes under `tenantKey(ctx, "settings")`.
- **Cache clearing:** `update_company_settings` writes to Postgres, then **deletes** the KV key, so the very next read is fresh.
- **Why a company-scoped key matters:** with a plain `settings` key, company A's cached currency would be served to company B. That is the classic cache leak from book lesson 18.12.

**Sign-in (SSO, README part 6):** this is optional and **skipped**. The idea is that a company links its own Google Workspace or Okta, and staff who sign in through it land in that company automatically.

---

## 6. Tenant-scoped helpers for keys, objects, messages, runs and events (Outline 6)

See section 3. Memorise one rule from AGENTS.md:

> *"KV keys, Durable Object names, cache entries and log fields start with the company (`org:<orgId>:...`), built with the tenant helpers."*

And for background work:

> *"Every queue message, Workflow run, task and event carries the tenant envelope (`orgId`, `userId`, `requestId`), and the handler re-checks it before touching data."*

---

## 7. A company's life: invite, switch, remove, close (Outline 7)

**README (Build prompt 5):** *"The plugin's endpoints expect a signed-in browser session, not the connector's OAuth token, so the tools write through Better Auth's database adapter inside the tenant context, checking the caller's admin role themselves, and the invitee accepts on a signed-in page of the server. The server sends no email, so accept an invitation only for a signed-in user whose verified email matches it, and write that limit down in TENANCY.md."*

**Simply, step by step:**

1. **Invite.** The admin says "invite sara@x.com". The `invite_member` tool:
   - checks `who.role === "admin"`
   - checks Sara isn't already a member
   - creates an `invitation` row through Better Auth's adapter
   - returns a **link**, because there is no email sending. The admin sends it themselves.
2. **Accept.** Sara opens `/accept-invitation?id=...` and signs in or signs up **with that same email**. Then she presses Accept, which calls Better Auth's built-in endpoint. Better Auth checks that the invitation is pending and unexpired and that the email matches.
3. **The "verified email" catch.** Nobody's email is verified, because we never send a verification mail. So `ALLOW_UNVERIFIED_INVITES="true"` lets a matching but unverified email accept. This is written down as Limit 1 in TENANCY.md. In production you'd add an email provider and set it to false.
4. **Switch.** No tool switches the company. `list_my_companies` tells the user to **reconnect** and pick the other company on the picker, which gives a new token for the other company.
5. **Remove.** `remove_member` is admin-only, marked `destructiveHint: true`, and you can't remove yourself. It deletes the member row, so that person's next request gets a 403 from `resolveTenant`.
6. **Close.** This is an operator job, not a tool (see TENANCY.md).

**Annotations recap (from Step 02):**

| Tool | Annotations | Why |
|---|---|---|
| `invite_member` | `readOnlyHint: false`, `idempotentHint: true` | Inviting twice returns the same link. |
| `remove_member` | `destructiveHint: true` | Clients should confirm before calling it. |

---

## 8. Proving isolation with cross-tenant tests (Outline 8)

**README (Build prompt 7):** *"tests that act as company A and try to reach company B through every tool ... guessed order IDs, note and resource URIs, KV keys, a query with its WHERE clause removed (RLS must still block it), switching to a company the user doesn't belong to, and access after removal. Every attempt must fail."*

**Simply:** a cross-tenant test **passes only when the attack fails**. Read `test/tenancy/cross-tenant.test.ts` top to bottom. It's the best summary of this step. The full table of attempts and results is in TENANCY.md, "Test results".

Two attempts worth remembering for interviews:

- **"WHERE removed":** `SELECT DISTINCT org_id FROM orders` with no filter. If RLS works, each company sees only its own id. This proves the *database* protects you even when *your code* has a bug.
- **"Same id in both databases":** order `SO-1001` may exist for both companies. The tool must return the caller's own `SO-1001`, never the other one.

---

## 9. Testing in Claude and ChatGPT (Outline 9)

The prompts are in `YOUR-TODO.md`, part 3.

**README warning:** *"a company picker that works locally can loop once deployed."* That is why you test a user in **two** companies on the **deployed** server.

---

## Glossary (say each in one sentence)

| Term | One sentence |
|---|---|
| **Tenant** | A customer company served by the same deployment. |
| **Tenant context** | The `{orgId, userId, role, tier}` built once per request from the token plus a fresh membership check. |
| **Tenant router** | The one function that turns a tenant context into a database connection. |
| **Pool / bridge / silo** | Shared tables with RLS, a schema per tenant, a database per tenant. |
| **Tier** | Which model a company is on: shared or dedicated. |
| **Tenant-scoped key** | A name that starts with the company: `org:<orgId>:...`. |
| **Tenant envelope** | `{orgId, userId, requestId}` carried by background work and re-checked on handling. |
| **Noisy neighbour** | One tenant's heavy use slowing everyone else. You fix it with per-company limits or the dedicated tier. |
| **Fail closed** | When unsure, refuse. Don't fall back to something that might leak. |

---

## Self-check before the practice questions

Answer these out loud, then do the README's 15 practice questions without AI.

1. Why must the company come from the token and not from a tool argument?
2. A removed member's token hasn't expired. What stops them, and where in the code?
3. Why is the tier stored in D1 and not in Postgres?
4. What happens if `HYPERDRIVE_ENTERPRISE` is missing from the Worker?
5. Why does the KV key start with `org:<orgId>:`? What leak would happen without it?
6. Why can't `invite_member` simply call Better Auth's `/organization/invite-member` endpoint?
7. Why does the dedicated database still need RLS?
8. Name two things a cross-tenant test tries, and what "pass" means for it.
