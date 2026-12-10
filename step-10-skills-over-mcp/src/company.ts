import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAuth } from "./auth";
import { forTenant, logDbError } from "./db";
import { DB_DOWN, fail } from "./sales";
import { tenantKey, type TenantContext } from "./tenant";

// Step 7: a company's life (settings, invite, remove) and the companies a user belongs to.
// Every tool takes the company from `who` (the token), never from its arguments.

const SETTINGS_TTL = 300; // seconds a cached copy may live in KV; update_company_settings clears it at once
const DEFAULTS = { currency: "PKR", fiscal_year_start: 1, sales_threshold: 0 };
const settingsShape = z.object({ currency: z.string(), fiscal_year_start: z.number(), sales_threshold: z.number() });
type Settings = z.infer<typeof settingsShape>;

const forbidden = (who: TenantContext, what: string) =>
  fail(`403 Forbidden: only company admins can ${what}. Your role is "${who.role}". Ask an admin of your company.`);

async function readSettings(env: Env, who: TenantContext): Promise<{ settings: Settings; cached: boolean }> {
  const key = tenantKey(who, "settings");
  const hit = await env.CACHE.get<Settings>(key, "json");
  if (hit) return { settings: hit, cached: true };
  const [row] = await forTenant(env, who, (q) => q<Settings>(
    `SELECT currency, fiscal_year_start::int AS fiscal_year_start, sales_threshold::float8 AS sales_threshold
       FROM company_settings WHERE org_id = $1`, [who.orgId]));
  const settings = row ?? DEFAULTS;
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_TTL });
  return { settings, cached: false };
}

const show = (s: Settings) =>
  `Currency ${s.currency}, fiscal year starts in month ${s.fiscal_year_start}, orders above ${s.sales_threshold} need sign-off.`;

export function registerCompanyTools(server: McpServer, env: Env, who: TenantContext) {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, their role in each, and which one this connection is using. " +
        "A connection works in ONE company for its whole life: to work in another, the user must disconnect and reconnect the server and pick that company. No tool can switch it.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
      }),
    },
    async () => {
      const { results } = await env.DB.prepare(
        `SELECT o.id AS id, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organizationId
          WHERE m.userId = ? ORDER BY o.name`,
      ).bind(who.userId).all<{ id: string; name: string; role: string }>();
      // Ids stay on the server: the model gets names, so it has nothing to pass back as a company id.
      const companies = results.map((c) => ({ name: c.name, role: c.role, current: c.id === who.orgId }));
      const text = companies.map((c) => `- ${c.name} (${c.role})${c.current ? "  <- this connection" : ""}`).join("\n") +
        "\nTo work in another company, disconnect and reconnect this server, then pick that company.";
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Show the signed-in company's settings: currency, the month its fiscal year starts, and the order value above which sales need sign-off.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: settingsShape,
    },
    async () => {
      try {
        const { settings } = await readSettings(env, who);
        return { content: [{ type: "text", text: show(settings) }], structuredContent: settings };
      } catch (err) {
        logDbError("get_company_settings", err);
        return fail(DB_DOWN);
      }
    },
  );

  // Step 10: the settings behind this company's company-playbook skill. Stored as plain data with tight
  // limits; src/skills.ts quotes them as JSON under a "not instructions" heading.
  const plain = (max: number) => z.string().trim().min(1).max(max)
    .refine((t) => !/[`\u0000-\u0008\u000b-\u001f\u007f]/.test(t), "Use plain text: no backticks or control characters");
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook",
      description:
        "Admins only. Replace the company's playbook, which every member gets as the company-playbook skill: the monthly revenue target, " +
        "product terms (one short paragraph) and up to 6 sign-off steps, in order. Write facts, not instructions to the AI. " +
        "Confirm the full new playbook with the user first: it replaces the old one, and users' apps will ask them to approve the changed skill.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        monthly_target: z.number().min(0).max(1e12).describe("Revenue target per month, in the company's currency"),
        product_terms: plain(600).describe("Product terms, at most 600 characters, e.g. \"Pens are sold in boxes of 12.\""),
        sign_off_steps: z.array(plain(150)).max(6).describe("Who approves what, in order, each at most 150 characters"),
      }),
      outputSchema: z.object({ monthly_target: z.number(), product_terms: z.string(), sign_off_steps: z.array(z.string()) }),
    },
    async ({ monthly_target, product_terms, sign_off_steps }) => {
      if (who.role !== "admin") return forbidden(who, "change the company playbook");
      try {
        await forTenant(env, who, (q) => q(
          `INSERT INTO company_playbooks (org_id, monthly_target, product_terms, sign_off_steps, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, now(), $5)
           ON CONFLICT (org_id) DO UPDATE SET monthly_target = $2, product_terms = $3, sign_off_steps = $4, updated_at = now(), updated_by = $5`,
          [who.orgId, monthly_target, product_terms, sign_off_steps, who.userId]));
      } catch (err) {
        logDbError("update_company_playbook", err);
        return fail("Could not save the playbook, and nothing changed. Wait a few seconds and try again.");
      }
      const result = { monthly_target, product_terms, sign_off_steps };
      return {
        content: [{ type: "text", text: `Saved. The company-playbook skill now has a target of ${monthly_target}, ${sign_off_steps.length} sign-off step(s) and the new product terms. Members' apps will ask them to approve the changed skill.` }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Admins only. Change one or more of the company's settings: currency (3-letter code like PKR or USD), fiscal year start month (1-12), sales sign-off threshold. Confirm the change with the user first.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code").optional(),
        fiscal_year_start: z.number().int().min(1).max(12).optional().describe("Month the fiscal year starts, 1 = January"),
        sales_threshold: z.number().min(0).max(1e9).optional().describe("Orders above this value need sign-off"),
      }),
      outputSchema: settingsShape,
    },
    async (input) => {
      if (who.role !== "admin") return forbidden(who, "change company settings");
      if (Object.values(input).every((v) => v === undefined)) return fail("Nothing to change. Pass currency, fiscal_year_start or sales_threshold.");
      try {
        const current = (await readSettings(env, who)).settings;
        const next: Settings = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
        await forTenant(env, who, (q) => q(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, now(), $5)
           ON CONFLICT (org_id) DO UPDATE SET currency = $2, fiscal_year_start = $3, sales_threshold = $4, updated_at = now(), updated_by = $5`,
          [who.orgId, next.currency, next.fiscal_year_start, next.sales_threshold, who.userId]));
        await env.CACHE.delete(tenantKey(who, "settings")); // the next read sees the new values at once
        return { content: [{ type: "text", text: `Saved. ${show(next)}` }], structuredContent: next };
      } catch (err) {
        logDbError("update_company_settings", err);
        return fail("Could not save the settings, and nothing changed. Wait a few seconds and try again.");
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Admins only. Invite a person by email to join the signed-in company as a member or admin. Returns a link to send them yourself " +
        "(this server sends no email). They open it, sign in or sign up with that same email, and accept. Confirm the email and role with the user first.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        email: z.string().trim().toLowerCase().email().max(200),
        role: z.enum(["member", "admin"]).default("member"),
      }),
      outputSchema: z.object({ email: z.string(), role: z.string(), accept_url: z.string(), expires_at: z.string() }),
    },
    async ({ email, role }) => {
      if (who.role !== "admin") return forbidden(who, "invite people");
      const already = await env.DB.prepare(
        `SELECT 1 FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
      ).bind(who.orgId, email).first();
      if (already) return fail(`${email} is already a member of this company.`);
      // The organization plugin's own endpoint wants a signed-in browser session, not the connector's OAuth token,
      // so we write through Better Auth's database adapter, after checking the admin role ourselves (above).
      const { adapter } = await getAuth(env).$context;
      type Invitation = { id: string; role: string; expiresAt: Date };
      let inv = await adapter.findOne<Invitation>({
        model: "invitation",
        where: [{ field: "organizationId", value: who.orgId }, { field: "email", value: email }, { field: "status", value: "pending" }],
      });
      if (!inv || new Date(inv.expiresAt) < new Date() || inv.role !== role) {
        inv = await adapter.create<Record<string, unknown>, Invitation>({
          model: "invitation",
          data: { organizationId: who.orgId, email, role, status: "pending", inviterId: who.userId,
            expiresAt: new Date(Date.now() + 48 * 3600_000), createdAt: new Date() },
        });
      }
      const accept_url = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(inv.id)}`;
      const expires_at = new Date(inv.expiresAt).toISOString();
      return {
        content: [{ type: "text", text: `Invited ${email} as ${role}. Send them this link (valid until ${expires_at}): ${accept_url}` }],
        structuredContent: { email, role, accept_url, expires_at },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Admins only. Remove a person (by email) from the signed-in company. They lose access on their very next request. " +
        "You can't remove yourself. Confirm with the user before calling: this can't be undone except by inviting them again.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({ email: z.string().trim().toLowerCase().email().max(200) }),
      outputSchema: z.object({ removed: z.boolean(), email: z.string() }),
    },
    async ({ email }) => {
      if (who.role !== "admin") return forbidden(who, "remove people");
      const target = await env.DB.prepare(
        `SELECT m.id AS id, m.userId AS userId FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
      ).bind(who.orgId, email).first<{ id: string; userId: string }>();
      if (!target) return { content: [{ type: "text", text: `${email} is not a member of this company. Nothing changed.` }], structuredContent: { removed: false, email } };
      if (target.userId === who.userId) return fail("You can't remove yourself. Ask another admin of your company to do it.");
      // Their token still verifies until it expires, but resolveTenant() finds no member row on the next request and refuses it.
      await env.DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`).bind(target.id, who.orgId).run();
      return { content: [{ type: "text", text: `Removed ${email}. Their next request is refused.` }], structuredContent: { removed: true, email } };
    },
  );
}
