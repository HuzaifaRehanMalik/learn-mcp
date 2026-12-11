import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError } from "./db";
import { DB_DOWN, fail } from "./sales";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { UI } from "./widgets";
import { checkEnvelope, companyTier, envelope, resolveTenant, type TenantContext, type TenantEnvelope } from "./tenant";

// Step 13: a year-long sales report as a Cloudflare Workflow (durable execution).
//
// The Workflow is a list of named steps. Each step's return value is saved by Cloudflare, so if the Worker
// crashes or a step fails, the run resumes after the last finished step and only the failed step runs again
// (up to its retry limit). That's why every step below is safe to run twice:
//   check starter     reads D1 only
//   count orders      reads Neon only
//   read page N       reads Neon only (a page of orders, keyset-paged, folded into partial totals)
//   compute totals    pure: merges the pages' partial totals, no I/O
//   save report       UPDATE ... WHERE run_id = this run: writing the same summary twice changes nothing
//   wait for approval step.waitForEvent: the instance sleeps (no CPU, no cost) until approve_report sends the event
//   publish           re-checks both people in D1, then UPDATE ... WHERE status = 'awaiting_approval'
// Every Neon query goes through forTenant (the step 7 tenant router), with the company from the run's
// tenant envelope, re-checked against D1 first: the person may have been removed since they started it.

export const MAX_DAYS = 366; // "a year of orders": anything longer needs the user's go-ahead (step 14)
export const MAX_TASK_DAYS = 3 * 366; // the longest report at all, even with a go-ahead
export const ANSWER_TIMEOUT = "1 day";
export const PAGE_SIZE = 200; // orders per "read page" step: small results, well under the 1 MiB step limit
export const APPROVAL_TIMEOUT = "7 days";
const STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

export type ReportParams = { envelope: TenantEnvelope; run_id: string; from: string; to: string };
export type Approval = { approver_id: string; org_id: string };
export type SizeAnswer = { user_id: string; org_id: string; confirmed: boolean };
export type InputRequest = { key: "confirm_size"; message: string; orders: number; days: number };
type Money = number; // in cents while adding up, so many small amounts don't drift
type Partial = {
  months: Record<string, { orders: number; units: number; revenue: Money }>;
  products: Record<string, { units: number; revenue: Money }>;
  customers: Record<string, { orders: number; revenue: Money }>;
};
export type ReportSummary = {
  period: { from: string; to: string };
  total: { orders: number; units: number; revenue: number };
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { product: string; units: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
};
export type ReportOutcome = { status: "published" | "refused" | "expired" | "cancelled"; reason?: string };

const empty = (): Partial => ({ months: {}, products: {}, customers: {} });
const cents = (x: number) => Math.round(x * 100);
const money = (c: Money) => Math.round(c) / 100;

// Folds a page of order lines into partial totals. An order's lines always arrive in the same page
// (pages are whole orders), so counting orders per month and per customer is exact.
function fold(lines: { order_id: string; month: string; customer: string; product: string; quantity: number; line_total: number }[]): Partial {
  const p = empty();
  const seen = new Set<string>();
  for (const l of lines) {
    const first = !seen.has(l.order_id);
    seen.add(l.order_id);
    const m = (p.months[l.month] ??= { orders: 0, units: 0, revenue: 0 });
    const pr = (p.products[l.product] ??= { units: 0, revenue: 0 });
    const cu = (p.customers[l.customer] ??= { orders: 0, revenue: 0 });
    if (first) { m.orders++; cu.orders++; }
    m.units += l.quantity; m.revenue += cents(l.line_total);
    pr.units += l.quantity; pr.revenue += cents(l.line_total);
    cu.revenue += cents(l.line_total);
  }
  return p;
}

export function mergeTotals(from: string, to: string, parts: Partial[]): ReportSummary {
  const all = empty();
  for (const p of parts) {
    for (const [k, v] of Object.entries(p.months)) { const t = (all.months[k] ??= { orders: 0, units: 0, revenue: 0 }); t.orders += v.orders; t.units += v.units; t.revenue += v.revenue; }
    for (const [k, v] of Object.entries(p.products)) { const t = (all.products[k] ??= { units: 0, revenue: 0 }); t.units += v.units; t.revenue += v.revenue; }
    for (const [k, v] of Object.entries(p.customers)) { const t = (all.customers[k] ??= { orders: 0, revenue: 0 }); t.orders += v.orders; t.revenue += v.revenue; }
  }
  const by_month = Object.entries(all.months).sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({ month, orders: v.orders, units: v.units, revenue: money(v.revenue) }));
  return {
    period: { from, to },
    total: {
      orders: by_month.reduce((s, m) => s + m.orders, 0),
      units: by_month.reduce((s, m) => s + m.units, 0),
      revenue: money(Object.values(all.months).reduce((s, m) => s + m.revenue, 0)),
    },
    by_month,
    top_products: Object.entries(all.products).sort(([pa, a], [pb, b]) => b.revenue - a.revenue || pa.localeCompare(pb)).slice(0, 10)
      .map(([product, v]) => ({ product, units: v.units, revenue: money(v.revenue) })),
    top_customers: Object.entries(all.customers).sort(([ca, a], [cb, b]) => b.revenue - a.revenue || ca.localeCompare(cb)).slice(0, 10)
      .map(([customer, v]) => ({ customer, orders: v.orders, revenue: money(v.revenue) })),
  };
}

// ---- The Workflow ----

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    const { envelope: who, run_id, from, to } = event.payload;
    const env = this.env;
    const company = () => companyTier(env, who.orgId);
    const note = (current_step: string, extra = "") => async (q: (sql: string, p?: unknown[]) => Promise<unknown>) =>
      q(`UPDATE sales_reports SET current_step = $3, updated_at = now() ${extra} WHERE org_id = $1 AND run_id = $2`, [who.orgId, run_id, current_step]);

    // Ends the run as refused, recording why. Used whenever someone lost the right to continue.
    const refuse = async (reason: string): Promise<ReportOutcome> => {
      await step.do("record refusal", STEP, async () => {
        await forTenant(env, await company(), (q) => q(
          `UPDATE sales_reports SET status = 'refused', refused_reason = $3, current_step = 'refused', updated_at = now()
            WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`, [who.orgId, run_id, reason]));
        return true;
      });
      return { status: "refused", reason };
    };

    // Ends the run as cancelled (step 14): the user said no, didn't answer, or was removed while it waited.
    const cancel = async (reason: string): Promise<ReportOutcome> => {
      await step.do("record cancellation", STEP, async () => {
        await forTenant(env, await company(), (q) => q(
          `UPDATE sales_reports SET status = 'cancelled', refused_reason = $3, input_request = NULL, current_step = 'cancelled', updated_at = now()
            WHERE org_id = $1 AND run_id = $2 AND status = 'running'`, [who.orgId, run_id, reason]));
        return true;
      });
      return { status: "cancelled", reason };
    };

    // The tenant context for this run, re-checked in D1. Returned by a step so a replay doesn't re-ask.
    const starter = await step.do("check starter", STEP, async () => {
      const t = await checkEnvelope(env, who);
      return t ? { orgId: t.orgId, userId: t.userId, role: t.role, tier: t.tier, dbBinding: t.dbBinding, requestId: t.requestId } : null;
    });
    if (!starter) return refuse("The person who started this report is no longer a member of the company.");

    const total = await step.do("count orders", STEP, () => forTenant(env, starter, async (q) => {
      await note("count orders")(q);
      const [r] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date`,
        [starter.orgId, from, to]);
      return r.n;
    }));

    // Step 14: more than a year is a big job, so ask first. The task moves to input_required (tasks/get shows the
    // question from input_request), and the run sleeps in step.waitForEvent until tasks/update brings the answer.
    const span = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    if (span > MAX_DAYS) {
      await step.do("ask to confirm size", STEP, () => forTenant(env, starter, async (q) => {
        const ask: InputRequest = {
          key: "confirm_size",
          message: `This report covers ${Math.round(span / 30.4)} months (${from} to ${to}) and ${total} orders, more than the usual one year. Run it anyway?`,
          orders: total,
          days: span,
        };
        await q(`UPDATE sales_reports SET input_request = $3::jsonb, current_step = 'waiting for you to confirm the size', updated_at = now()
                  WHERE org_id = $1 AND run_id = $2 AND status = 'running'`, [starter.orgId, run_id, JSON.stringify(ask)]);
        return true;
      }));
      let answer: SizeAnswer;
      try {
        answer = (await step.waitForEvent<SizeAnswer>("wait for size answer", { type: "size-answer", timeout: ANSWER_TIMEOUT })).payload;
      } catch {
        return cancel(`Nobody confirmed the report size within ${ANSWER_TIMEOUT}.`);
      }
      // Authority at run time: the answer must come from the starter, who must STILL be a member now.
      const verdict = await step.do("check size answer", STEP, async () => {
        if (answer.org_id !== who.orgId || answer.user_id !== who.userId) return "The answer came from someone other than the person who started the report.";
        if (!(await checkEnvelope(env, who))) return "The person who started this report was removed from the company while it waited for their answer.";
        if (!answer.confirmed) return "You chose not to run a report longer than a year.";
        await forTenant(env, starter, (q) => q(`UPDATE sales_reports SET input_request = NULL, current_step = 'confirmed, reading orders', updated_at = now()
                                                 WHERE org_id = $1 AND run_id = $2`, [starter.orgId, run_id]));
        return null;
      });
      if (verdict) return cancel(verdict);
    }

    // Keyset paging on (order_date, order_id): each page starts after the last order of the one before,
    // so a page never repeats or skips an order, however many there are.
    const parts: Partial[] = [];
    let after: { date: string; id: string } = { date: "0001-01-01", id: "" };
    for (let page = 1; page <= Math.max(1, Math.ceil(total / PAGE_SIZE)); page++) {
      const cursor = after;
      const res = await step.do(`read page ${page}`, STEP, () => forTenant(env, starter, async (q) => {
        await note(`read page ${page} of ${Math.max(1, Math.ceil(total / PAGE_SIZE))}`)(q);
        const lines = await q<{ order_id: string; order_date: string; month: string; customer: string; product: string; quantity: number; line_total: number }>(
          `WITH page AS (
             SELECT order_id, order_date, customer_id FROM orders
              WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date AND (order_date, order_id) > ($4::date, $5)
              ORDER BY order_date, order_id LIMIT $6)
           SELECT pg.order_id, to_char(pg.order_date, 'YYYY-MM-DD') AS order_date, to_char(pg.order_date, 'YYYY-MM') AS month,
                  cu.name AS customer, p.name AS product, i.quantity, round(i.quantity * i.unit_price, 2)::float8 AS line_total
             FROM page pg
             JOIN order_items i ON i.org_id = $1 AND i.order_id = pg.order_id
             JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
             JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = pg.customer_id
            ORDER BY pg.order_date, pg.order_id`,
          [starter.orgId, from, to, cursor.date, cursor.id, PAGE_SIZE]);
        const last = lines.at(-1);
        return { partial: fold(lines), last: last ? { date: last.order_date, id: last.order_id } : null };
      }));
      parts.push(res.partial);
      if (!res.last) break;
      after = res.last;
    }

    const summary = await step.do("compute totals", async () => mergeTotals(from, to, parts));

    await step.do("save report", STEP, () => forTenant(env, starter, async (q) => {
      await q(`UPDATE sales_reports SET summary = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for an admin to approve', updated_at = now()
                WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`,
        [starter.orgId, run_id, JSON.stringify(summary)]);
      return true;
    }));

    let approval: Approval;
    try {
      approval = (await step.waitForEvent<Approval>("wait for approval", { type: "approval", timeout: APPROVAL_TIMEOUT })).payload;
    } catch {
      await step.do("record expiry", STEP, async () => {
        await forTenant(env, await company(), (q) => q(
          `UPDATE sales_reports SET status = 'expired', current_step = 'expired', refused_reason = 'Nobody approved it within ${APPROVAL_TIMEOUT}.', updated_at = now()
            WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`, [who.orgId, run_id]));
        return true;
      });
      return { status: "expired", reason: `Nobody approved it within ${APPROVAL_TIMEOUT}.` };
    }

    // Authority at run time, right before publishing: is the approver STILL an admin of this company,
    // and is the starter STILL a member? Either may have changed while the run waited.
    const check = await step.do("check approver", STEP, async () => {
      if (approval.org_id !== who.orgId) return "The approval came from another company.";
      const approver = await resolveTenant(env, approval.approver_id, who.orgId);
      if (!approver || approver.role !== "admin") return "The person who approved it is no longer an admin of the company.";
      if (!(await checkEnvelope(env, who))) return "The person who started this report is no longer a member of the company.";
      return null;
    });
    if (check) return refuse(check);

    await step.do("publish", STEP, () => forTenant(env, starter, async (q) => {
      await q(`UPDATE sales_reports SET status = 'published', approved_by = $3, published_at = now(), current_step = 'published', updated_at = now()
                WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`, [starter.orgId, run_id, approval.approver_id]);
      return true;
    }));
    return { status: "published" };
  }
}

// ---- Tools ----

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), "Not a real date");
const runId = z.string().trim().regex(/^rpt_[a-z0-9]{8,40}$/, "Use the run id start_sales_report returned, e.g. rpt_1a2b3c...");

const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
// Default period: the 12 full months before this one.
export function defaultPeriod(today = new Date()) {
  const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const to = new Date(first.getTime() - 86_400_000);
  const from = new Date(Date.UTC(first.getUTCFullYear() - 1, first.getUTCMonth(), 1));
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

export type Row = {
  started_by: string; status: string; current_step: string; summary: ReportSummary | null; refused_reason: string | null;
  period_from: string; period_to: string; input_request: InputRequest | null; created_at: string; updated_at: string;
};

// Reads a run for the caller's company only. Another company's run id reads as "not found".
export async function readRun(env: Env, who: Pick<TenantContext, "orgId" | "tier" | "dbBinding">, run_id: string): Promise<Row | undefined> {
  const [row] = await forTenant(env, who, (q) => q<Row>(
    `SELECT started_by, status, current_step, summary, refused_reason, input_request,
            to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
       FROM sales_reports WHERE org_id = $1 AND run_id = $2`, [who.orgId, run_id]));
  return row;
}

export const shortSummary = (s: ReportSummary) =>
  `${s.period.from} to ${s.period.to}: ${s.total.orders} order(s), ${s.total.units} unit(s), revenue ${s.total.revenue}. ` +
  `Best month ${[...s.by_month].sort((a, b) => b.revenue - a.revenue)[0]?.month ?? "-"}, ` +
  `top product ${s.top_products[0]?.product ?? "-"}, top customer ${s.top_customers[0]?.customer ?? "-"}.`;

const statusShape = z.object({
  run_id: z.string(),
  workflow_status: z.string(),
  report_status: z.string(),
  current_step: z.string(),
  error: z.string().nullable(),
  question: z.string().nullable(),
  summary: z.string().nullable(),
  report: z.record(z.string(), z.unknown()).nullable(),
});

// Starts a run for `who` and returns its id. Shared with step 14's task version.
export async function startReport(env: Env, who: TenantContext, period: { from: string; to: string }): Promise<{ run_id: string } | { error: string }> {
  const run_id = `rpt_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  try {
    // The row first, so get_report_status can always find a run that exists, and see who owns it.
    await forTenant(env, who, (q) => q(
      `INSERT INTO sales_reports (org_id, run_id, started_by, period_from, period_to) VALUES ($1, $2, $3, $4::date, $5::date)`,
      [who.orgId, run_id, who.userId, period.from, period.to]));
  } catch (err) {
    logDbError("start_sales_report", err);
    return { error: DB_DOWN };
  }
  try {
    // The run id IS the instance id. The params carry the tenant envelope, never anything the model typed
    // except the two dates, which were validated above.
    await env.SALES_REPORT.create({ id: run_id, params: { envelope: envelope(who), run_id, ...period } satisfies ReportParams });
  } catch (err) {
    console.error("start_sales_report: could not start the workflow", (err as Error).name);
    await forTenant(env, who, (q) => q(`UPDATE sales_reports SET status = 'failed', current_step = 'not started', updated_at = now() WHERE org_id = $1 AND run_id = $2`,
      [who.orgId, run_id])).catch(() => {});
    return { error: "Could not start the report. Wait a few seconds and call start_sales_report again." };
  }
  return { run_id };
}

export async function reportStatus(env: Env, who: TenantContext, run_id: string) {
  const row = await readRun(env, who, run_id);
  if (!row) return null;
  let workflow_status = "unknown";
  let error: string | null = null;
  try {
    const s = await (await env.SALES_REPORT.get(run_id)).status();
    workflow_status = s.status;
    error = s.error ? `${s.error.name}: ${s.error.message}`.slice(0, 300) : null;
  } catch {
    workflow_status = "unknown"; // e.g. the instance's history was already cleaned up; the row still has the result
  }
  return {
    run_id,
    workflow_status,
    report_status: row.status,
    current_step: row.current_step,
    error: error ?? row.refused_reason,
    question: row.status === "running" && row.input_request ? row.input_request.message : null,
    summary: row.summary ? shortSummary(row.summary) : null,
    report: row.status === "published" || row.status === "awaiting_approval" ? (row.summary as unknown as Record<string, unknown>) : null,
  };
}

export function registerReportTools(server: McpServer, env: Env, who: TenantContext) {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Start building a sales report in the background: totals by month, top products and top customers for up to one year of orders " +
        "(default: the last 12 full months). Returns a run id straight away. Then call get_report_status with it until report_status is " +
        "awaiting_approval, show the user the summary, and ask a company admin to approve it with approve_report.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        from: isoDate.optional().describe("First day, YYYY-MM-DD. Leave out with `to` for the last 12 full months."),
        to: isoDate.optional().describe("Last day, YYYY-MM-DD"),
      }),
      outputSchema: z.object({ run_id: z.string(), from: z.string(), to: z.string() }),
    },
    async ({ from, to }) => {
      const period = from && to ? { from, to } : from || to ? null : defaultPeriod();
      if (!period) return fail("Give both from and to, or neither (for the last 12 full months).");
      if (period.from > period.to) return fail(`from (${period.from}) is after to (${period.to}). Swap them and call again.`);
      if (days(period.from, period.to) > MAX_DAYS) return fail(`A report covers at most one year (${MAX_DAYS} days). Pick a shorter period, or start one report per year.`);
      const r = await startReport(env, who, period);
      if ("error" in r) return fail(r.error);
      return {
        content: [{ type: "text", text: `Report ${r.run_id} started for ${period.from} to ${period.to}. Call get_report_status with this id to follow it.` }],
        structuredContent: { run_id: r.run_id, ...period },
      };
    },
  );

  // Step 14: shown as the TaskStatus widget, which keeps checking until the report is built, then shows it.
  registerAppTool(server,
    "get_report_status",
    {
      _meta: { ui: { resourceUri: UI.taskStatus } },
      title: "Check a sales report",
      description:
        "How a sales report run is going: the Workflow's status, the current step, any error, and once it's built a short summary plus the full report. " +
        "report_status is running, awaiting_approval (built, an admin must approve it), published, refused (with the reason), expired, cancelled or failed. " +
        "If question is set, the report is waiting for the user to confirm its size: ask them (apps with MCP Tasks show it as a form). " +
        "If it is still running, wait a few seconds and call again.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({ run_id: runId }),
      outputSchema: statusShape,
    },
    async ({ run_id }) => {
      let r: Awaited<ReturnType<typeof reportStatus>>;
      try {
        r = await reportStatus(env, who, run_id);
      } catch (err) {
        logDbError("get_report_status", err);
        return fail(DB_DOWN);
      }
      if (!r) return fail(`No report ${run_id} in your company. Check the id from start_sales_report.`);
      const text = `Report ${run_id}: ${r.report_status} (workflow ${r.workflow_status}, step: ${r.current_step}).` +
        (r.error ? ` ${r.error}` : "") + (r.question ? `\nWaiting for an answer: ${r.question}` : "") + (r.summary ? `\n${r.summary}` : "");
      return { content: [{ type: "text", text }], structuredContent: r };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a built sales report (report_status awaiting_approval) so the Workflow publishes it. Only company admins can approve. " +
        "Show the user the summary from get_report_status and get their go-ahead first.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({ run_id: runId }),
      outputSchema: z.object({ run_id: z.string(), approved: z.boolean() }),
    },
    async ({ run_id }) => {
      if (who.role !== "admin") return fail(`403 Forbidden: only company admins can approve reports. Your role is "${who.role}". Ask an admin of your company.`);
      let row: Row | undefined;
      try {
        row = await readRun(env, who, run_id);
      } catch (err) {
        logDbError("approve_report", err);
        return fail(DB_DOWN);
      }
      // Another company's run is "not found": the event is never sent to it.
      if (!row) return fail(`No report ${run_id} in your company. Check the id from start_sales_report.`);
      if (row.status !== "awaiting_approval") {
        return fail(`Report ${run_id} is ${row.status}, so it can't be approved now.${row.status === "running" ? " Wait until get_report_status says awaiting_approval." : ""}`);
      }
      try {
        await (await env.SALES_REPORT.get(run_id)).sendEvent({ type: "approval", payload: { approver_id: who.userId, org_id: who.orgId } satisfies Approval });
      } catch (err) {
        console.error("approve_report: could not send the event", (err as Error).name);
        return fail("Could not reach the report's Workflow. Wait a few seconds and call approve_report again.");
      }
      return {
        content: [{ type: "text", text: `Approval sent for ${run_id}. The report is published once the Workflow re-checks your role; call get_report_status to see it.` }],
        structuredContent: { run_id, approved: true },
      };
    },
  );
}
