import { env } from "cloudflare:workers";
import { Client } from "pg";
import { serveMcp } from "../src/index";
import type { Caller as Identity } from "../src/index";

let nextId = 1;

// The default caller: an admin of the "demo" company, which the migrations fill with sample sales. Tests that need someone else pass their own identity.
export const alice: Identity = { userId: "alice", orgId: "demo", role: "admin" };

// Sends one JSON-RPC request over MCP as `who` (token checks are tested separately in auth.test.ts).
export async function rpc(method: string, params: Record<string, unknown> = {}, who: Identity = alice) {
  const req = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: { Host: "localhost:8787", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const res = await serveMcp(env, req, who);
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as { result?: any; error?: { code: number; message: string } };
}

// Calls one tool over MCP as `who` and returns the tool result.
export async function callTool(name: string, args: Record<string, unknown> = {}, who: Identity = alice) {
  const msg = await rpc("tools/call", { name, arguments: args }, who);
  return msg.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any;
  };
}

// Opens one plain pg connection for a test and always closes it.
export async function withClient<T>(connectionString: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString });
  c.on("error", () => {});
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

// The connector role (what the Worker uses) and the owner role (migrations; bypasses RLS on Neon).
export const connectorUrl = () => env.HYPERDRIVE.connectionString;
export const ownerUrl = () => (env as unknown as { TEST_OWNER_URL: string }).TEST_OWNER_URL;

// Runs SQL as the owner with a company set, the way the seed script does.
export async function asOwner<T = Record<string, unknown>>(orgId: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return withClient(ownerUrl(), async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await c.query(sql, params);
    await c.query("COMMIT");
    return rows as T[];
  });
}

// Gives `orgId` a copy of the demo catalog and customers (no orders), the way db/seed.mjs does.
// Tests that write use their own company, so the read tests on "demo" never see their rows.
export async function seedCompanyFromDemo(orgId: string) {
  for (const [table, cols] of [
    ["categories", "category_id, name"],
    ["products", "product_id, category_id, name, list_price"],
    ["customers", "customer_id, name, email, city"],
  ]) {
    const rows = await asOwner("demo", `SELECT ${cols} FROM ${table} WHERE org_id = 'demo'`);
    await asOwner(orgId,
      `INSERT INTO ${table} (org_id, ${cols})
       SELECT $1, ${cols} FROM jsonb_populate_recordset(NULL::${table}, $2::jsonb) ON CONFLICT DO NOTHING`,
      [orgId, JSON.stringify(rows)]);
  }
}

// Makes `userId` a member of `orgId` in the sign-in database (D1), the way signing up and accepting an
// invitation would. Background work (steps 12+) re-checks membership there before it writes anything.
export async function addMember(orgId: string, userId: string, role = "member") {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
      .bind(userId, userId, `${userId}@example.test`, now, now),
    env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, orgId, orgId, now),
    env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(orgId, userId),
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(`m-${orgId}-${userId}`, orgId, userId, role, now),
  ]);
}

export async function removeMember(orgId: string, userId: string) {
  await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(orgId, userId).run();
}

// Sends one request the 2026-07-28 way (step 14): per-request capabilities in _meta, and the Mcp-Method /
// Mcp-Name headers that must match the body. `tasks` says whether this client declares the Tasks extension.
export async function rpc2026(method: string, params: Record<string, unknown> = {}, who: Identity = alice, tasks = true) {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} }, ...(tasks ? { extensions: { "io.modelcontextprotocol/tasks": {} } } : {}) },
  };
  const name = method === "tools/call" ? String(params.name) : method.startsWith("tasks/") ? String(params.taskId) : undefined;
  const req = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: {
      Host: "localhost:8787", "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta } }),
  });
  const res = await serveMcp(env, req, who);
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as { result?: any; error?: { code: number; message: string } };
}
