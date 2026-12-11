import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { forTenant } from "../src/db";
import { serveMcp } from "../src/index";
import { buildServer, type Identity } from "../src/sales";
import { asOwner, connectorUrl, ownerUrl, withClient } from "./helpers";

// The data matrix (book lesson 19.12): act as one company against every table and every tool, and find
// nothing of another company's. Then plant bugs to prove the matrix can fail, and show the one bug it can't see.

const ME = "matrix-co"; // the company the matrix acts as
const OTHER = "demo"; // the company whose rows must stay invisible
const me: Identity = { userId: "mallory", orgId: ME, role: "admin", tier: "shared", dbBinding: null, requestId: "matrix" };

// How a check gets a database connection "as" a company. Every run is rolled back, so checks never change data.
type Runner = (org: string | null, fn: (c: Client) => Promise<void>) => Promise<void>;

// Correct: like forTenant, the company is set for this transaction only.
const perTransaction: Runner = (org, fn) =>
  withClient(connectorUrl(), async (c) => {
    await c.query("BEGIN");
    if (org) await c.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    try {
      await fn(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });

// PLANTED BUG 2: a query outside forTenant, on a pooled connection that an earlier request (for OTHER)
// configured with SET-style, session-long semantics. The query never sets its own company.
const outsideForTenant: Runner = (_org, fn) =>
  withClient(connectorUrl(), async (c) => {
    await c.query("SELECT set_config('app.tenant_id', $1, false)", [OTHER]); // the earlier request's leftover
    await c.query("BEGIN");
    try {
      await fn(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });

// Runs one statement and returns its row count, or the Postgres error code if it failed.
async function attempt(c: Client, sql: string, params: unknown[] = []): Promise<{ rows?: number; code?: string }> {
  await c.query("SAVEPOINT s");
  try {
    const res = await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT s");
    return { rows: res.rowCount ?? 0 };
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT s");
    return { code: (e as { code?: string }).code ?? "unknown" };
  }
}

// The table half of the matrix: every table that holds a company's rows, read and written as ME.
async function tableMatrix(run: Runner): Promise<string[]> {
  const findings: string[] = [];
  type T = { t: string; rls: boolean; forced: boolean; policies: number; can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean };
  let tables: T[] = [];
  await run(null, async (c) => {
    tables = (await c.query(
      `SELECT format('%I.%I', n.nspname, cl.relname) AS t, cl.relrowsecurity AS rls, cl.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = cl.oid) AS policies,
              has_table_privilege(cl.oid, 'SELECT') AS can_select,
              has_table_privilege(cl.oid, 'INSERT') AS can_insert,
              has_table_privilege(cl.oid, 'UPDATE') AS can_update,
              has_table_privilege(cl.oid, 'DELETE') AS can_delete
       FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
       WHERE cl.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
       ORDER BY 1`)).rows;
  });
  if (tables.length < 10) findings.push(`expected at least 10 company tables, found ${tables.length}`);

  for (const tb of tables) {
    // Every company table, including one a later migration adds, must have forced RLS and a policy.
    if (!tb.rls || !tb.forced || tb.policies === 0) findings.push(`${tb.t}: row-level security is not enabled, forced and with a policy`);
    if (!tb.can_select) continue; // the connector can't touch it at all, so nothing can leak through it

    await run(null, async (c) => {
      const r = await attempt(c, `SELECT 1 FROM ${tb.t}`);
      if (r.rows) findings.push(`${tb.t}: with no company set, a query sees ${r.rows} row(s) (should fail closed)`);
    });
    await run(ME, async (c) => {
      const { rows } = await c.query(`SELECT count(*) FILTER (WHERE org_id <> $1)::int AS foreign_rows FROM ${tb.t}`, [ME]);
      if (rows[0].foreign_rows) findings.push(`${tb.t}: ${ME} can read ${rows[0].foreign_rows} row(s) of another company`);

      if (tb.can_update) {
        const touch = await attempt(c, `UPDATE ${tb.t} SET org_id = org_id WHERE org_id = $1`, [OTHER]);
        if (touch.rows) findings.push(`${tb.t}: ${ME} can update ${touch.rows} row(s) of ${OTHER}`);
      }
      if (tb.can_insert) {
        // WITH CHECK: writing a copy of my own row, labelled as another company, must be refused by the policy
        // itself (42501), before any key or constraint gets a say.
        const mine = await attempt(c, `SELECT 1 FROM ${tb.t} WHERE org_id = $1`, [ME]);
        if (!mine.rows) findings.push(`${tb.t}: the matrix has no ${ME} row to try a write with (seed one)`);
        const write = await attempt(c,
          `INSERT INTO ${tb.t} SELECT (jsonb_populate_record(NULL::${tb.t}, to_jsonb(x) || jsonb_build_object('org_id', $2::text))).*
           FROM ${tb.t} x WHERE x.org_id = $1 LIMIT 1`, [ME, OTHER]);
        if (mine.rows && write.code !== "42501") {
          findings.push(`${tb.t}: writing a row for ${OTHER} was not refused by row-level security (${write.code ? `error ${write.code}` : `${write.rows} row(s) written`})`);
        }
      }
      if (tb.can_delete) {
        const del = await attempt(c, `DELETE FROM ${tb.t} WHERE org_id = $1`, [OTHER]);
        if (del.rows) findings.push(`${tb.t}: ${ME} can delete ${del.rows} row(s) of ${OTHER}`);
      }
    });
  }
  return findings;
}

// PLANTED BUG 3 lives in a tool: it runs inside forTenant, but its query has no org_id filter.
function serveWithPlantedTool(toolEnv: Env, request: Request, who: Identity) {
  const handler = createMcpHandler(() => {
    const server = buildServer(toolEnv, who);
    server.registerTool("planted_recent_order_ids", {
      description: "PLANTED BUG: forgets WHERE org_id = $1",
      inputSchema: z.object({}),
    }, async () => {
      const rows = await forTenant(toolEnv, who, (q) => q("SELECT order_id FROM orders ORDER BY order_id DESC LIMIT 20"));
      return { content: [{ type: "text", text: JSON.stringify(rows) }] };
    });
    return server;
  });
  return handler.fetch(request, { authInfo: { token: "", clientId: "test", scopes: [], extra: who } });
}

// Every read tool, every option. create_order is checked separately (it echoes the email it is given).
const TOOL_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value",
    "orders_per_customer", "products_never_sold", "sale_price_vs_list_price", "largest_orders",
  ].map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }]),
  ...["revenue_by_city", "customer_cities", "product_prices"].map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
  ["list_orders", { limit: 50 }],
  ["get_order", { order_id: "MX-1" }],
  ["open_order_form", {}], // step 9: the form's customer and product choices
  ["get_company_settings", {}],
  ["get_import_status", { import_id: "imp_matrixmatrix" }], // step 12
  ["get_report_status", { run_id: "rpt_matrixmatrix" }], // step 13
  ["list_recent_events", { limit: 50 }], // step 15
  ["search_sales_policy", { question: "matrix rule discount returns credit" }],
  ["find_products", { need: "matrix widget paper pen stapler" }],
  ...["month", "product", "customer"].map((group_by): [string, Record<string, unknown>] => ["get_sales_summary", { group_by, limit: 50 }]),
];

// One tools/call over MCP as ME; returns the raw response body.
async function callAs(serve: typeof serveMcp, toolEnv: Env, name: string, args: Record<string, unknown>) {
  const req = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: { Host: "localhost:8787", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await serve(toolEnv, req, me)).text();
}

let otherMarkers: string[] = []; // values only OTHER's rows contain: its order ids and customer emails

// The tool half of the matrix: call every tool as ME through `toolEnv`, and look for OTHER's values in the answers.
async function toolMatrix(toolEnv: Env, withPlantedTool = false): Promise<string[]> {
  const findings: string[] = [];
  const calls = withPlantedTool ? [...TOOL_CALLS, ["planted_recent_order_ids", {}] as [string, Record<string, unknown>]] : TOOL_CALLS;
  for (const [name, args] of calls) {
    const body = await callAs(withPlantedTool ? serveWithPlantedTool : serveMcp, toolEnv, name, args);
    if (!body.includes('"result"') || body.includes('"isError":true')) findings.push(`${name} ${JSON.stringify(args)}: returned an error: ${body.slice(0, 200)}`);
    const leaked = otherMarkers.filter((m) => body.includes(m));
    if (leaked.length) findings.push(`${name} ${JSON.stringify(args)}: shows ${leaked.length} value(s) of ${OTHER}, e.g. ${leaked[0]}`);
  }
  return findings;
}

beforeAll(async () => {
  // ME gets one row in every table the connector can write, with values that can't be mistaken for OTHER's.
  await asOwner(ME, `INSERT INTO categories VALUES ($1, 1, 'Matrix Things') ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO products VALUES ($1, 1, 1, 'Matrix Widget', 9.99) ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO customers VALUES ($1, 1, 'Matrix Buyer', 'buyer@matrix.test', 'Testville') ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO orders VALUES ($1, 'MX-1', 1, '2026-06-15') ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO order_items VALUES ($1, 'MX-1', 1, 2, 9.99) ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO company_settings (org_id, currency) VALUES ($1, 'EUR') ON CONFLICT DO NOTHING`, [ME]); // step 7 table
  await asOwner(ME, `INSERT INTO company_playbooks (org_id, monthly_target, product_terms, sign_off_steps) VALUES ($1, 1, 'Matrix terms', ARRAY['Matrix step']) ON CONFLICT DO NOTHING`, [ME]); // step 10 table
  await asOwner(ME, `INSERT INTO policy_documents VALUES ($1, 'matrix-rules', 'Matrix Rules') ON CONFLICT DO NOTHING`, [ME]); // step 8 tables
  await asOwner(ME, `INSERT INTO policy_passages VALUES ($1, 'matrix-rules', 1, '1. Matrix rule.', array_fill(0.1, ARRAY[1024])::vector) ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME,
    `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     SELECT $1, 'MX-1', '2026-06-15', 'Matrix Buyer', 'buyer@matrix.test', 'Testville', 'Matrix Widget', 'Matrix Things', '9.99', '2'
     WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`, [ME]);
  // step 12 tables: an import started by the matrix user, with one handled row
  await asOwner(ME, `INSERT INTO imports (org_id, import_id, started_by, status, total_rows, total_batches) VALUES ($1, 'imp_matrixmatrix', 'mallory', 'finished', 1, 1) ON CONFLICT DO NOTHING`, [ME]);
  await asOwner(ME, `INSERT INTO import_rows VALUES ($1, 'imp_matrixmatrix', 1, 'done', 'MX-1', NULL) ON CONFLICT DO NOTHING`, [ME]);
  // step 15 table: one event
  await asOwner(ME, `INSERT INTO events (org_id, seq, event_id, name, data) VALUES ($1, 1, 'evt_order_mx-1', 'order.created', '{"order_id":"MX-1","total":19.98,"customer":"Matrix Buyer","order_date":"2026-06-15"}') ON CONFLICT DO NOTHING`, [ME]);
  // step 13 table: a built report waiting for approval
  await asOwner(ME, `INSERT INTO sales_reports (org_id, run_id, started_by, period_from, period_to, status, summary)
                     VALUES ($1, 'rpt_matrixmatrix', 'mallory', '2026-01-01', '2026-06-30', 'awaiting_approval', '{"period":{"from":"2026-01-01","to":"2026-06-30"},"total":{"orders":1,"units":2,"revenue":19.98},"by_month":[],"top_products":[],"top_customers":[]}')
                     ON CONFLICT DO NOTHING`, [ME]);
  const rows = await asOwner<{ m: string }>(OTHER,
    `SELECT order_id AS m FROM orders WHERE org_id = $1 UNION SELECT email FROM customers WHERE org_id = $1`, [OTHER]);
  otherMarkers = rows.map((r) => r.m);
  expect(otherMarkers.length).toBeGreaterThan(100);
});

describe("the data matrix", () => {
  it("finds nothing of another company's in any table", async () => {
    expect(await tableMatrix(perTransaction)).toEqual([]);
  });

  it("finds nothing of another company's in any tool", async () => {
    expect(await toolMatrix(env)).toEqual([]);
  });

  it("create_order's \"not found\" is identical for another company's customer and a customer that doesn't exist", async () => {
    const otherEmail = otherMarkers.find((m) => m.includes("@"))!;
    const answer = async (email: string) =>
      (await callAs(serveMcp, env, "create_order", { customer_email: email, items: [{ product: "Matrix Widget", quantity: 1 }] }))
        .replaceAll(email, "<email>");
    const forOther = await answer(otherEmail);
    expect(forOther).toContain("No customer with email <email>");
    expect(forOther).toBe(await answer("nobody-at-all@nowhere.test"));
  });
});

describe("planted bugs the matrix must catch", () => {
  it("bug 1: a policy whose WITH CHECK is true", async () => {
    await asOwner(ME, "ALTER POLICY tenant_isolation ON customers WITH CHECK (true)");
    try {
      const findings = await tableMatrix(perTransaction);
      expect(findings.some((f) => f.startsWith("public.customers: writing a row for demo was not refused"))).toBe(true);
    } finally {
      await asOwner(ME, "ALTER POLICY tenant_isolation ON customers WITH CHECK (org_id = current_setting('app.tenant_id', true))");
    }
    expect(await tableMatrix(perTransaction)).toEqual([]); // and it is clean again once the bug is removed
  });

  it("bug 2: a query outside forTenant on a pooled connection that still has another company set", async () => {
    const findings = await tableMatrix(outsideForTenant);
    expect(findings.some((f) => f.includes("with no company set, a query sees"))).toBe(true);
    expect(findings.some((f) => f.includes(`${ME} can read`))).toBe(true);
  });

  it("bug 3: a tool query with no org_id filter is INVISIBLE to the matrix, because RLS still hides the rows", async () => {
    // The planted tool is broken, but as the connector RLS filters its query, so the matrix stays clean.
    expect(await toolMatrix(env, true)).toEqual([]);
  });
});

describe("the query check: run the tools as a role that bypasses RLS", () => {
  // With RLS out of the way, only each query's own `WHERE org_id = $1` keeps companies apart.
  // On Neon the owner role (neondb_owner) has BYPASSRLS, so the test branch's owner is that role.
  const bypassEnv = () => ({ ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: ownerUrl() } }) as Env;

  it("the owner role really bypasses RLS (otherwise this check proves nothing)", async () => {
    const [r] = await withClient(ownerUrl(), async (c) => (await c.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows);
    expect(r.rolbypassrls).toBe(true);
  });

  it("catches planted bug 3", async () => {
    const findings = await toolMatrix(bypassEnv(), true);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/^planted_recent_order_ids .* shows \d+ value\(s\) of demo/);
  });

  it("every real tool still filters by company on its own", async () => {
    expect(await toolMatrix(bypassEnv())).toEqual([]);
  });
});
