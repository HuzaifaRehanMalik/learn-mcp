import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError, type Query } from "./db";
import { createOrderIn, DB_DOWN, fail } from "./sales";
import { checkEnvelope, envelope, type TenantContext, type TenantEnvelope, type Tier } from "./tenant";

// Step 12: bulk order import through Cloudflare Queues.
//
//   bulk_import_orders (producer)   checks the CSV header and size, records the import in Neon, puts the rows
//                                   on the order-imports queue in batches of 50, and returns an import id at once.
//   queue() consumer (this file)    re-checks the tenant envelope, then saves each row as an order through the
//                                   tenant router, one transaction per batch.
//   get_import_status               rows done, rows failed and why, and whether the import has finished.
//
// The queue delivers each message AT LEAST once, so a batch can arrive twice. The consumer is idempotent:
// every handled row gets an import_rows record (company, import, row number) in the same transaction as its
// order, and a row that already has one is skipped. Saving the order and its record together is what makes
// "skip if recorded" safe: there is no moment where the order exists and the record doesn't.

export const MAX_CSV_CHARS = 100_000; // the CSV travels inside the tool call, through the model's context
export const MAX_ROWS = 1000;
export const BATCH_SIZE = 50;
export const IMPORT_ROLES = ["admin", "member"]; // who may import orders (the same people who may create_order)
const COLUMNS = ["customer_email", "product", "quantity", "order_date"] as const;
const REQUIRED = ["customer_email", "product", "quantity"];

export type ImportRow = { row_number: number; customer_email: string; product: string; quantity: string; order_date: string };
export type ImportMessage = { kind: "order-import"; envelope: TenantEnvelope; import_id: string; batch: number; rows: ImportRow[] };

const messageShape = z.object({
  kind: z.literal("order-import"),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  import_id: z.string().regex(/^imp_[a-z0-9]{8,40}$/),
  batch: z.number().int().min(1),
  rows: z.array(z.object({
    row_number: z.number().int().min(1),
    customer_email: z.string(),
    product: z.string(),
    quantity: z.string(),
    order_date: z.string(),
  })).min(1).max(BATCH_SIZE),
});

// ---- CSV ----

// A small RFC 4180 reader: commas, double-quoted fields, "" inside quotes, \n or \r\n line ends.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== "")); // blank lines don't count as rows
}

// Header check and size limits, done in the tool so a wrong file is refused before anything is queued.
export function readImportCsv(csv: string): { rows: ImportRow[] } | { error: string } {
  if (csv.length > MAX_CSV_CHARS) return { error: `The CSV is ${csv.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller files and import each one.` };
  const table = parseCsv(csv.replace(/^﻿/, ""));
  if (table.length < 2) return { error: `The CSV needs a header line and at least one row. Header: ${COLUMNS.join(",")} (order_date is optional).` };
  const header = table[0].map((h) => h.trim().toLowerCase());
  const unknown = header.filter((h) => !(COLUMNS as readonly string[]).includes(h));
  const missing = REQUIRED.filter((c) => !header.includes(c));
  const doubled = header.filter((h, k) => header.indexOf(h) !== k);
  if (unknown.length || missing.length || doubled.length) {
    return { error: `The header must be ${COLUMNS.join(",")} (order_date is optional, any order).` +
      (missing.length ? ` Missing: ${missing.join(", ")}.` : "") + (unknown.length ? ` Not allowed: ${unknown.join(", ")}.` : "") +
      (doubled.length ? ` Repeated: ${doubled.join(", ")}.` : "") + " Nothing was imported." };
  }
  const body = table.slice(1);
  if (body.length > MAX_ROWS) return { error: `The CSV has ${body.length} rows; the limit is ${MAX_ROWS} per import. Split it and import each part.` };
  const col = (r: string[], name: string) => (header.indexOf(name) >= 0 ? (r[header.indexOf(name)] ?? "").trim() : "");
  return {
    rows: body.map((r, k) => ({
      row_number: k + 1, // row 1 = the first line after the header
      customer_email: col(r, "customer_email"),
      product: col(r, "product"),
      quantity: col(r, "quantity"),
      order_date: col(r, "order_date"),
    })),
  };
}

// One row's own checks. The catalog checks (customer, product) happen in createOrderIn, like create_order.
export function rowProblem(r: ImportRow): string | null {
  if (!z.string().email().max(200).safeParse(r.customer_email).success) return `customer_email "${r.customer_email.slice(0, 60)}" is not an email address`;
  if (!r.product || r.product.length > 100) return "product is empty or longer than 100 characters";
  if (!/^\d+$/.test(r.quantity) || +r.quantity < 1 || +r.quantity > 1000) return `quantity "${r.quantity.slice(0, 20)}" is not a whole number from 1 to 1000`;
  if (r.order_date && !(/^\d{4}-\d{2}-\d{2}$/.test(r.order_date) && new Date(r.order_date).toISOString().startsWith(r.order_date))) {
    return `order_date "${r.order_date.slice(0, 20)}" is not a real date in YYYY-MM-DD`;
  }
  return null;
}

// ---- Tools ----

const statusShape = z.object({
  import_id: z.string(),
  status: z.enum(["running", "finished", "refused"]),
  finished: z.boolean(),
  total_rows: z.number(),
  rows_done: z.number(),
  rows_failed: z.number(),
  rows_waiting: z.number(),
  refused_reason: z.string().nullable(),
  failures: z.array(z.object({ row: z.number(), reason: z.string() })),
  more_failures: z.number(),
});

export function registerImportTools(server: McpServer, env: Env, who: TenantContext) {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Import many orders at once from CSV text, in the background. Header: customer_email,product,quantity,order_date " +
        `(order_date optional, YYYY-MM-DD). Each row becomes one order with one product, at today's list price. At most ${MAX_ROWS} rows and ` +
        `${MAX_CSV_CHARS} characters. Returns an import id straight away; then call get_import_status with it until finished is true, ` +
        "and tell the user which rows failed and why. Confirm with the user before importing.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({ csv: z.string().min(1).max(MAX_CSV_CHARS + 1000).describe("The CSV text, header line first") }),
      outputSchema: z.object({ import_id: z.string(), total_rows: z.number(), batches: z.number() }),
    },
    async ({ csv }) => {
      if (!IMPORT_ROLES.includes(who.role)) return fail(`Your role "${who.role}" can't import orders. Ask an admin of your company.`);
      const read = readImportCsv(csv);
      if ("error" in read) return fail(read.error);
      const import_id = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const batches: ImportRow[][] = [];
      for (let k = 0; k < read.rows.length; k += BATCH_SIZE) batches.push(read.rows.slice(k, k + BATCH_SIZE));
      try {
        await forTenant(env, who, (q) => q(
          `INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)`,
          [who.orgId, import_id, who.userId, read.rows.length, batches.length]));
      } catch (err) {
        logDbError("bulk_import_orders", err);
        return fail(DB_DOWN);
      }
      try {
        // Every message carries the step 7 tenant envelope: the consumer gets the company from it, and re-checks it.
        await env.ORDER_IMPORTS.sendBatch(batches.map((rows, k) => ({
          body: { kind: "order-import", envelope: envelope(who), import_id, batch: k + 1, rows } satisfies ImportMessage,
          contentType: "json" as const,
        })));
      } catch (err) {
        console.error("bulk_import_orders: could not queue", (err as Error).name);
        await markRefused(env, who, import_id, "The import could not be queued, so nothing was imported.").catch(() => {});
        return fail("Could not queue the import, and nothing was imported. Wait a few seconds and call bulk_import_orders again.");
      }
      const result = { import_id, total_rows: read.rows.length, batches: batches.length };
      return {
        content: [{ type: "text", text: `Import ${import_id} started: ${result.total_rows} row(s) in ${result.batches} batch(es). Call get_import_status with this id to follow it.` }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "How far one of the user's imports has got: rows done, rows failed with the reason for each (the first 10, plus a count of the rest), " +
        "rows still waiting, and whether it has finished. Only imports this user started can be checked. If finished is false, wait a few seconds and call again.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({ import_id: z.string().trim().regex(/^imp_[a-z0-9]{8,40}$/, "Use the import id bulk_import_orders returned, e.g. imp_1a2b3c4d...") }),
      outputSchema: statusShape,
    },
    async ({ import_id }) => {
      type Head = { status: "running" | "finished" | "refused"; total_rows: number; refused_reason: string | null; done: number; failed: number };
      let head: Head | undefined;
      let failures: { row: number; reason: string }[] = [];
      try {
        await forTenant(env, who, async (q) => {
          [head] = await q<Head>(
            `SELECT i.status, i.total_rows, i.refused_reason,
                    count(r.*) FILTER (WHERE r.status = 'done')::int AS done,
                    count(r.*) FILTER (WHERE r.status = 'failed')::int AS failed
               FROM imports i LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
              WHERE i.org_id = $1 AND i.import_id = $2 AND i.started_by = $3
              GROUP BY i.status, i.total_rows, i.refused_reason`,
            [who.orgId, import_id, who.userId]);
          if (head) {
            failures = await q<{ row: number; reason: string }>(
              `SELECT row_number AS row, error AS reason FROM import_rows
                WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_number LIMIT 10`,
              [who.orgId, import_id]);
          }
        });
      } catch (err) {
        logDbError("get_import_status", err);
        return fail(DB_DOWN);
      }
      // Another company's import, someone else's import, and a made-up id all read the same: not found.
      if (!head) return fail(`No import ${import_id} that you started. Check the id from bulk_import_orders.`);
      const result = {
        import_id,
        status: head.status,
        finished: head.status !== "running",
        total_rows: head.total_rows,
        rows_done: head.done,
        rows_failed: head.failed,
        rows_waiting: head.status === "running" ? head.total_rows - head.done - head.failed : 0,
        refused_reason: head.refused_reason,
        failures,
        more_failures: Math.max(0, head.failed - failures.length),
      };
      const text =
        `Import ${import_id}: ${result.status}. ${result.rows_done} of ${result.total_rows} row(s) imported, ${result.rows_failed} failed` +
        (result.rows_waiting ? `, ${result.rows_waiting} still waiting` : "") + "." +
        (result.refused_reason ? ` Stopped: ${result.refused_reason}` : "") +
        (failures.length ? `\nFailed rows:\n${failures.map((f) => `row ${f.row}: ${f.reason}`).join("\n")}` : "") +
        (result.more_failures ? `\n...and ${result.more_failures} more failed row(s).` : "");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}

// ---- Consumer ----

// The company's database for a background job, from the company alone. Used only to mark an import refused
// after its starter lost the right to import (resolveTenant() then gives null, so there's no context to use).
async function companyTier(env: Env, orgId: string): Promise<Pick<TenantContext, "orgId" | "tier" | "dbBinding">> {
  const row = await env.DB.prepare(`SELECT tier, db_binding AS dbBinding FROM tenants WHERE org_id = ?`).bind(orgId)
    .first<{ tier: Tier; dbBinding: string | null }>();
  return { orgId, tier: row?.tier ?? "shared", dbBinding: row?.dbBinding ?? null };
}

async function markRefused(env: Env, company: Pick<TenantContext, "orgId" | "tier" | "dbBinding">, import_id: string, reason: string) {
  await forTenant(env, company, (q) => q(
    `UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
      WHERE org_id = $1 AND import_id = $2 AND status = 'running'`, [company.orgId, import_id, reason]));
}

// When every row has a record, the import is finished. Safe to run after every batch, in any order.
async function finishIfDone(q: Query, orgId: string, import_id: string) {
  await q(
    `UPDATE imports i SET status = 'finished', finished_at = now()
      WHERE i.org_id = $1 AND i.import_id = $2 AND i.status = 'running'
        AND (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows`,
    [orgId, import_id]);
}

// Postgres errors caused by the row's data (class 22 data exception, 23 integrity): record and move on.
// Anything else (connection lost, timeout) is thrown, so the whole message is retried.
const isDataError = (err: unknown) => /^2[23]/.test(String((err as { code?: string }).code ?? ""));

export type BatchOutcome = "written" | "refused" | "ignored";

// Handles one queue message. `lastTry` is true for messages arriving from the dead-letter queue: their rows
// are not tried again, just recorded as failed, so the import can still finish and the user sees why.
// Throws only for errors worth retrying.
export async function handleImportMessage(env: Env, raw: unknown, lastTry = false): Promise<BatchOutcome> {
  const parsed = messageShape.safeParse(raw);
  if (!parsed.success) {
    console.error("order-imports: malformed message dropped"); // retrying can't fix it
    return "ignored";
  }
  const msg = parsed.data;
  // Authority at run time: the person may have been removed or demoted since they started the import.
  const tenant = await checkEnvelope(env, msg.envelope); // a D1 outage throws, and the message is retried
  if (!tenant || !IMPORT_ROLES.includes(tenant.role)) {
    const reason = tenant
      ? `The person who started it no longer has a role that may import orders ("${tenant.role}"). The remaining rows were not imported.`
      : "The person who started it is no longer a member of this company. The remaining rows were not imported.";
    await markRefused(env, await companyTier(env, msg.envelope.orgId), msg.import_id, reason);
    return "refused";
  }
  return forTenant(env, tenant, async (q): Promise<BatchOutcome> => {
    // One batch of an import at a time, so a duplicate delivery running in parallel waits, then skips every row.
    await q(`SELECT pg_advisory_xact_lock(hashtext('import:' || $1 || ':' || $2))`, [tenant.orgId, msg.import_id]);
    // The import must belong to the envelope's company AND to the envelope's user. RLS plus org_id = $1 means
    // a message naming another company's import id finds nothing here.
    const [imp] = await q<{ status: string; started_by: string }>(
      `SELECT status, started_by FROM imports WHERE org_id = $1 AND import_id = $2`, [tenant.orgId, msg.import_id]);
    if (!imp || imp.started_by !== tenant.userId) {
      console.error("order-imports: message for an import this company/user doesn't own, dropped");
      return "ignored";
    }
    if (imp.status !== "running") return "ignored"; // already refused or finished: nothing more to write
    const handled = new Set((await q<{ row_number: number }>(
      `SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`,
      [tenant.orgId, msg.import_id, msg.rows.map((r) => r.row_number)])).map((r) => r.row_number));
    const record = (row: number, status: "done" | "failed", order_id: string | null, error: string | null) => q(
      `INSERT INTO import_rows (org_id, import_id, row_number, status, order_id, error) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenant.orgId, msg.import_id, row, status, order_id, error]);

    for (const row of msg.rows) {
      if (handled.has(row.row_number)) continue; // a retried message: this row is already saved
      if (lastTry) { await record(row.row_number, "failed", null, "Could not be processed after several tries. Import this row again."); continue; }
      const problem = rowProblem(row);
      if (problem) { await record(row.row_number, "failed", null, problem); continue; }
      await q("SAVEPOINT import_row"); // one bad row rolls back only itself
      try {
        const res = await createOrderIn(q, tenant, {
          customer_email: row.customer_email,
          items: [{ product: row.product, quantity: Number(row.quantity) }],
          order_date: row.order_date || undefined,
        });
        if ("error" in res) {
          await q("ROLLBACK TO SAVEPOINT import_row");
          await record(row.row_number, "failed", null, res.error.replace(/ Check .*$/, "").slice(0, 300));
        } else {
          await record(row.row_number, "done", res.order_id, null);
          await q("RELEASE SAVEPOINT import_row");
        }
      } catch (err) {
        if (!isDataError(err)) throw err; // retry the whole batch; rows saved so far roll back with it
        await q("ROLLBACK TO SAVEPOINT import_row");
        await record(row.row_number, "failed", null, `The database refused this row (${(err as { code?: string }).code}).`);
      }
    }
    await finishIfDone(q, tenant.orgId, msg.import_id);
    return "written";
  });
}

// The Worker's queue() handler. order-imports: normal processing. order-imports-dlq: messages that failed
// every retry; their rows are recorded as failed so the import still finishes.
export async function handleImportQueue(batch: MessageBatch<unknown>, env: Env) {
  const lastTry = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    try {
      await handleImportMessage(env, message.body, lastTry);
      message.ack();
    } catch (err) {
      logDbError("order-imports consumer", err);
      // Transient: back off a little more each time. After max_retries the queue moves it to the dead-letter queue.
      message.retry({ delaySeconds: Math.min(60, 5 * 2 ** (message.attempts - 1)) });
    }
  }
}
