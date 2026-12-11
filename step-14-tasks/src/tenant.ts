// The tenant module (step 7). Every request resolves ONE tenant context, and every tool, resource,
// prompt and background job gets the company from it, never from tool input.

export type Tier = "shared" | "dedicated";

export type TenantContext = {
  orgId: string; // the company, from the verified token only
  userId: string; // the person, from the verified token only
  role: string; // read fresh from the member table on every request ("admin" | "member")
  tier: Tier; // which isolation model this company is on (tenants table)
  dbBinding: string | null; // dedicated tier only: the Hyperdrive binding of the company's own database
  requestId: string; // ties logs and later background work to the request that started it
};

// What every queue message, Workflow run, task and event carries from step 11 on.
// The handler re-checks it with resolveTenant() before touching data, because the person may
// have been removed or demoted since the message was sent.
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

// One D1 query per request: is the user still a member of the company in their token, with what role,
// and which tier is the company on? null = not a member any more (removed, or never was), so refuse.
// A company with no tenants row is on the shared tier: new sign-ups need no extra step.
export async function resolveTenant(env: Env, userId: string, orgId: string, requestId = crypto.randomUUID()): Promise<TenantContext | null> {
  if (!userId || !orgId) return null;
  const row = await env.DB.prepare(
    `SELECT m.role AS role, coalesce(t.tier, 'shared') AS tier, t.db_binding AS dbBinding
       FROM member m LEFT JOIN tenants t ON t.org_id = m.organizationId
      WHERE m.userId = ? AND m.organizationId = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string; tier: Tier; dbBinding: string | null }>();
  if (!row) return null;
  return { orgId, userId, role: row.role, tier: row.tier, dbBinding: row.dbBinding, requestId };
}

// A KV key (or cache key, or log field) that starts with the company: org:<orgId>:settings.
// Parts may not be empty or contain ":", so no caller can build a key that escapes its own company's prefix.
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  for (const p of [ctx.orgId, ...parts]) {
    if (!p || p.includes(":")) throw new Error(`tenantKey: invalid part ${JSON.stringify(p)}`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

// A Durable Object name (step 11) always starts with the company: tenantObjectName(ctx, "user", userId)
// = org:<orgId>:user:<userId>, so idFromName() gives one object per user per company and two companies never share one.
export const tenantObjectName = (ctx: Pick<TenantContext, "orgId">, ...parts: string[]) => tenantKey(ctx, ...parts);

export const envelope = (ctx: TenantContext): TenantEnvelope => ({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });

// Re-checks an envelope when background work is handled: same answer as a fresh request would get.
export const checkEnvelope = (env: Env, e: TenantEnvelope) => resolveTenant(env, e.userId, e.orgId, e.requestId);

// The company's database for background work, from the company alone (no membership check).
// Used only to RECORD that a job was refused after its starter lost the right (resolveTenant() then gives
// null, so there is no tenant context to write with). Never used to do the job itself.
export async function companyTier(env: Env, orgId: string): Promise<Pick<TenantContext, "orgId" | "tier" | "dbBinding">> {
  const row = await env.DB.prepare(`SELECT tier, db_binding AS dbBinding FROM tenants WHERE org_id = ?`).bind(orgId)
    .first<{ tier: Tier; dbBinding: string | null }>();
  return { orgId, tier: row?.tier ?? "shared", dbBinding: row?.dbBinding ?? null };
}
