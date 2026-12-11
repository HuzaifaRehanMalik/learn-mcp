import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import { callTool, rpc, withClient } from "../helpers";

// The cross-tenant suite (step 7). Two companies:
//   A = "demo",   shared tier: the shared database, kept apart by row-level security
//   B = "ent-co", dedicated tier: its own database ("enterprise"), through HYPERDRIVE_ENTERPRISE
// Every test acts as one company and tries to reach the other. It passes only if every attempt fails.
const A = "demo";
const B = "ent-co";
const B_ORDER = "ENT-1";
const B_EMAIL = "ceo@ent-co.test"; // a value that exists only in B's data: if it ever shows up for A, that's a leak
const enterpriseOwnerUrl = () => (env as unknown as { TEST_ENTERPRISE_OWNER_URL: string }).TEST_ENTERPRISE_OWNER_URL;

async function asEnterpriseOwner(sql: string, params: unknown[] = []) {
  return withClient(enterpriseOwnerUrl(), async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
    const { rows } = await c.query(sql, params);
    await c.query("COMMIT");
    return rows;
  });
}

// The tenant context the Worker would build for this user and company, or fail if it would refuse.
async function ctxFor(userId: string, orgId: string): Promise<TenantContext> {
  const ctx = await resolveTenant(env, userId, orgId);
  if (!ctx) throw new Error(`${userId} is not a member of ${orgId}`);
  return ctx;
}

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

beforeAll(async () => {
  const now = new Date().toISOString();
  const user = (id: string, email: string) =>
    env.DB.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`).bind(id, id, email, now, now);
  const member = (id: string, org: string, userId: string, role: string) =>
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`).bind(id, org, userId, role, now);
  await env.DB.batch([
    user("ann", "ann@demo.test"), user("mo", "mo@demo.test"), user("eli", "eli@ent-co.test"), user("dual", "dual@both.test"),
    env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Demo Traders', 'demo', ?)`).bind(A, now),
    env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Ent Co', 'ent-co', ?)`).bind(B, now),
    // B is on the dedicated tier: this row is the ONLY thing that sends it to its own database.
    env.DB.prepare(`INSERT INTO tenants (org_id, tier, db_binding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind(B),
    member("m-ann", A, "ann", "admin"), member("m-mo", A, "mo", "member"),
    member("m-eli", B, "eli", "admin"), member("m-dual-a", A, "dual", "member"), member("m-dual-b", B, "dual", "member"),
  ]);

  // B's own data, in B's own database: a catalog, one customer only B has, and one order.
  await asEnterpriseOwner(`INSERT INTO categories VALUES ($1, 1, 'Enterprise Things') ON CONFLICT DO NOTHING`, [B]);
  await asEnterpriseOwner(`INSERT INTO products VALUES ($1, 1, 1, 'Enterprise Server', 999) ON CONFLICT DO NOTHING`, [B]);
  await asEnterpriseOwner(`INSERT INTO customers VALUES ($1, 1, 'Ent CEO', $2, 'Lahore') ON CONFLICT DO NOTHING`, [B, B_EMAIL]);
  await asEnterpriseOwner(`INSERT INTO orders VALUES ($1, $2, 1, '2026-11-01') ON CONFLICT DO NOTHING`, [B, B_ORDER]);
  await asEnterpriseOwner(`INSERT INTO order_items VALUES ($1, $2, 1, 3, 999) ON CONFLICT DO NOTHING`, [B, B_ORDER]);
});

describe("one tenant context per request", () => {
  it("resolves company, role and tier from membership, never from input", async () => {
    expect(await ctxFor("ann", A)).toMatchObject({ orgId: A, role: "admin", tier: "shared", dbBinding: null });
    expect(await ctxFor("eli", B)).toMatchObject({ orgId: B, role: "admin", tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("refuses a company the user doesn't belong to (no switching into it)", async () => {
    expect(await resolveTenant(env, "ann", B)).toBeNull();
    expect(await resolveTenant(env, "eli", A)).toBeNull();
    expect(await resolveTenant(env, "nobody", A)).toBeNull();
  });

  it("no tool accepts a company or user id as input", async () => {
    const { result } = await rpc("tools/list");
    for (const t of result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      const bad = Object.keys(t.inputSchema.properties ?? {}).filter((k) => /org|company|tenant|user/i.test(k));
      expect(bad, t.name).toEqual([]);
    }
  });
});

describe("the tenant router: shared and dedicated databases", () => {
  it("each company's queries reach its own database", async () => {
    const dbOf = async (ctx: TenantContext) => (await forTenant(env, ctx, (q) => q<{ db: string }>("SELECT current_database() AS db")))[0].db;
    expect(await dbOf(await ctxFor("eli", B))).toBe(new URL(enterpriseOwnerUrl()).pathname.slice(1));
    expect(await dbOf(await ctxFor("ann", A))).not.toBe(await dbOf(await ctxFor("eli", B)));
  });

  it("a query with its WHERE clause removed still sees only its own company, on both databases (RLS)", async () => {
    const orgsSeen = async (ctx: TenantContext) =>
      (await forTenant(env, ctx, (q) => q<{ org_id: string }>("SELECT DISTINCT org_id FROM orders"))).map((r) => r.org_id);
    expect(await orgsSeen(await ctxFor("ann", A))).toEqual([A]);
    // The enterprise database also holds the migrations' demo rows; B still sees only its own.
    expect(await orgsSeen(await ctxFor("eli", B))).toEqual([B]);
  });

  it("every company table on the dedicated database has forced row-level security too", async () => {
    const rows = await withClient(enterpriseOwnerUrl(), async (c) => (await c.query(
      `SELECT cl.relname FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE cl.relkind = 'r' AND n.nspname IN ('public', 'staging')
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'org_id')
          AND NOT (cl.relrowsecurity AND cl.relforcerowsecurity)`)).rows);
    expect(rows).toEqual([]);
  });
});

describe("company A trying to reach company B", () => {
  it("a guessed order id from B is 'not found' for A", async () => {
    const asB = await callTool("get_order", { order_id: B_ORDER }, await ctxFor("eli", B));
    expect(text(asB)).toContain("Ent CEO"); // B sees its own order
    const asA = await callTool("get_order", { order_id: B_ORDER }, await ctxFor("ann", A));
    expect(asA.isError).toBe(true);
    expect(text(asA)).not.toContain("Ent CEO");
  });

  it("an order id that exists in BOTH databases still returns only the caller's own order", async () => {
    // The migrations put demo's orders in the enterprise database too. B asking for one of demo's ids sees nothing.
    const [{ order_id }] = await forTenant(env, await ctxFor("ann", A), (q) => q<{ order_id: string }>("SELECT order_id FROM orders WHERE org_id = $1 LIMIT 1", [A]));
    expect((await callTool("get_order", { order_id }, await ctxFor("ann", A))).isError).toBeFalsy();
    expect((await callTool("get_order", { order_id }, await ctxFor("eli", B))).isError).toBe(true);
  });

  it("an extra argument naming B is ignored: the company still comes from the token", async () => {
    const res = await callTool("get_order", { order_id: B_ORDER, org_id: B }, await ctxFor("ann", A));
    expect(text(res)).not.toContain("Ent CEO");
  });

  it("no read tool shows B's data to A", async () => {
    const a = await ctxFor("ann", A);
    for (const [name, args] of [["list_orders", { limit: 100 }], ["get_sales_summary", { group_by: "customer", limit: 100 }]] as const) {
      const res = await callTool(name, args, a);
      expect(JSON.stringify(res)).not.toContain(B_ORDER);
      expect(JSON.stringify(res)).not.toContain("Ent CEO");
    }
  });
});

describe("per-company settings in KV", () => {
  it("A's change never shows up for B, and every cache key starts with the company", async () => {
    const saved = await callTool("update_company_settings", { currency: "usd" }, await ctxFor("ann", A));
    expect(saved.isError).toBeFalsy();
    expect(saved.structuredContent.currency).toBe("USD");
    expect((await callTool("get_company_settings", {}, await ctxFor("mo", A))).structuredContent.currency).toBe("USD");
    expect((await callTool("get_company_settings", {}, await ctxFor("eli", B))).structuredContent.currency).toBe("PKR");
    const keys = (await env.CACHE.list()).keys.map((k) => k.name);
    expect(keys).toContain(`org:${A}:settings`);
    expect(keys).toContain(`org:${B}:settings`);
    for (const k of keys) expect(k).toMatch(/^org:[^:]+:/);
  });

  it("the cache is cleared on update, so the next read is fresh", async () => {
    await callTool("get_company_settings", {}, await ctxFor("eli", B)); // warm the cache
    await callTool("update_company_settings", { sales_threshold: 1234 }, await ctxFor("eli", B));
    expect((await callTool("get_company_settings", {}, await ctxFor("dual", B))).structuredContent.sales_threshold).toBe(1234);
  });
});

describe("roles and a company's life", () => {
  it("a member calling an admin tool gets a 403", async () => {
    const mo = await ctxFor("mo", A);
    for (const [name, args] of [
      ["update_company_settings", { currency: "EUR" }], ["invite_member", { email: "x@demo.test" }], ["remove_member", { email: "ann@demo.test" }],
    ] as const) {
      const res = await callTool(name, args, mo);
      expect(res.isError, name).toBe(true);
      expect(text(res)).toContain("403");
    }
  });

  it("a demoted admin loses admin rights on the very next request", async () => {
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE id = 'm-ann'`).run();
    try {
      const res = await callTool("update_company_settings", { currency: "EUR" }, await ctxFor("ann", A));
      expect(text(res)).toContain("403");
    } finally {
      await env.DB.prepare(`UPDATE member SET role = 'admin' WHERE id = 'm-ann'`).run();
    }
  });

  it("an admin invites by email and gets a link to send; the invitation belongs to the admin's company", async () => {
    const res = await callTool("invite_member", { email: "New.Person@Demo.test", role: "member" }, await ctxFor("ann", A));
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.accept_url).toMatch(/\/accept-invitation\?id=/);
    const again = await callTool("invite_member", { email: "new.person@demo.test", role: "member" }, await ctxFor("ann", A));
    expect(again.structuredContent.accept_url).toBe(res.structuredContent.accept_url); // idempotent
    const row = await env.DB.prepare(`SELECT organizationId, email, status FROM invitation WHERE email = 'new.person@demo.test'`).first();
    expect(row).toEqual({ organizationId: A, email: "new.person@demo.test", status: "pending" });
    expect(text(await callTool("invite_member", { email: "mo@demo.test" }, await ctxFor("ann", A)))).toContain("already a member");
  });

  it("list_my_companies shows names and roles, never ids, and says how to switch", async () => {
    const res = await callTool("list_my_companies", {}, await ctxFor("dual", B));
    expect(res.structuredContent.companies).toEqual([
      { name: "Demo Traders", role: "member", current: false },
      { name: "Ent Co", role: "member", current: true },
    ]);
    expect(text(res)).toContain("reconnect");
  });

  it("an admin can't remove themselves", async () => {
    expect(text(await callTool("remove_member", { email: "eli@ent-co.test" }, await ctxFor("eli", B)))).toContain("can't remove yourself");
  });

  it("a removed member loses access on their next request, in that company only", async () => {
    const before = await ctxFor("dual", B); // a context (like a token) obtained before removal
    const res = await callTool("remove_member", { email: "dual@both.test" }, await ctxFor("eli", B));
    expect(res.structuredContent).toEqual({ removed: true, email: "dual@both.test" });
    expect(await resolveTenant(env, "dual", B)).toBeNull(); // index.ts answers 403 for this
    expect(await resolveTenant(env, before.userId, before.orgId)).toBeNull();
    expect(await resolveTenant(env, "dual", A)).not.toBeNull(); // still in the other company
  });
});
