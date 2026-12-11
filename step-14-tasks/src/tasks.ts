import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { logDbError } from "./db";
import { fail } from "./sales";
import type { TenantContext } from "./tenant";
import {
  defaultPeriod, MAX_DAYS, MAX_TASK_DAYS, readRun, shortSummary, startReport,
  type InputRequest, type Row, type SizeAnswer,
} from "./reports";
import { forTenant } from "./db";

// Step 14: the step 13 report Workflow, exposed through the MCP Tasks extension (io.modelcontextprotocol/tasks).
//
//   generate_sales_report  returns a task handle at once (resultType "task") to clients that declared the
//                          extension; the task id IS the Workflow instance id (and the sales_reports key).
//   tasks/get              maps the run to a task: working (with the current step as progress), input_required
//                          (with an elicitation form), completed (the saved report), failed or cancelled.
//   tasks/update           carries the user's answer to the form back to the Workflow (step.waitForEvent).
//   tasks/cancel           terminates the Workflow instance.
// Every one of them first finds the run in sales_reports for the CALLER'S company, so a task id from
// another company is "not found" and its Workflow is never touched. Clients without the extension get the
// same work through start_sales_report and get_report_status (step 13), which stay as the fallback.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities";
export const POLL_MS = 2000;
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // how long a finished task can still be read

type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

// Did THIS request's client say it understands tasks? (2026-07-28: per-request capabilities in _meta.)
export function clientSupportsTasks(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } })?.mcpReq?.envelope;
  const caps = envelope?.[CLIENT_CAPS] as { extensions?: Record<string, unknown> } | undefined;
  return !!caps?.extensions && TASKS_EXTENSION in caps.extensions;
}

const notFound = (taskId: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, `Task ${taskId} not found.`);

// The elicitation form for the size question: one yes/no field.
function formFor(ask: InputRequest) {
  return {
    [ask.key]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: ask.message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Run the report anyway", description: `${ask.orders} orders over ${ask.days} days` } },
          required: ["confirm"],
        },
      },
    },
  };
}

// One run, as the Task the extension defines. `workflow` is the Workflow instance's own status.
export function toTask(taskId: string, row: Row, workflow: { status: string; error?: { name: string; message: string } } | null) {
  const base = { taskId, createdAt: row.created_at, lastUpdatedAt: row.updated_at, ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_MS };
  const done = (s: TaskStatus, extra: Record<string, unknown> = {}) => ({ ...base, status: s, ...extra });
  if (row.summary && ["awaiting_approval", "published", "refused", "expired"].includes(row.status)) {
    const text = `${shortSummary(row.summary)} Report status: ${row.status}${row.status === "awaiting_approval" ? " (an admin can approve it with approve_report)" : ""}.`;
    return done("completed", {
      statusMessage: `Report built (${row.status}).`,
      result: { content: [{ type: "text", text }], structuredContent: row.summary, isError: false },
    });
  }
  if (row.status === "cancelled") return done("cancelled", { statusMessage: row.refused_reason ?? "Cancelled." });
  if (row.status === "refused" || row.status === "failed") {
    return done("failed", { statusMessage: row.refused_reason ?? "Failed.", error: { code: -32603, message: row.refused_reason ?? "The report could not be built." } });
  }
  if (workflow?.status === "terminated") return done("cancelled", { statusMessage: "Cancelled." });
  if (workflow?.status === "errored") {
    return done("failed", { statusMessage: "The report failed.", error: { code: -32603, message: `${workflow.error?.name ?? "Error"}: ${workflow.error?.message ?? "unknown"}`.slice(0, 300) } });
  }
  if (row.input_request) return done("input_required", { statusMessage: row.input_request.message, inputRequests: formFor(row.input_request) });
  return done("working", { statusMessage: row.current_step });
}

async function findRun(env: Env, who: TenantContext, taskId: string): Promise<Row> {
  if (!/^rpt_[a-z0-9]{8,40}$/.test(taskId)) throw notFound(taskId);
  let row: Row | undefined;
  try {
    row = await readRun(env, who, taskId);
  } catch (err) {
    logDbError("tasks", err);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not reach the sales database. Try again in a few seconds.");
  }
  if (!row) throw notFound(taskId); // another company's task reads exactly like one that doesn't exist
  return row;
}

async function workflowStatus(env: Env, taskId: string) {
  try {
    return await (await env.SALES_REPORT.get(taskId)).status();
  } catch {
    return null; // history already cleaned up: the row alone decides
  }
}

const isTerminal = (row: Row) => row.status !== "running";

export function registerTaskSupport(server: McpServer, env: Env, who: TenantContext) {
  const raw = server.server as unknown as {
    setRequestHandler: (method: string, schema: { params: z.ZodType }, handler: (params: any, ctx: unknown) => Promise<unknown>) => void;
    registerCapabilities: (caps: Record<string, unknown>) => void;
  };
  raw.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  raw.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string() }).passthrough() }, async ({ taskId }) => {
    const row = await findRun(env, who, taskId);
    return toTask(taskId, row, isTerminal(row) ? null : await workflowStatus(env, taskId));
  });

  raw.setRequestHandler("tasks/update", {
    params: z.object({ taskId: z.string(), inputResponses: z.record(z.string(), z.unknown()).optional() }).passthrough(),
  }, async ({ taskId, inputResponses: inParams }, ctx) => {
    // The SDK lifts inputResponses out of params onto ctx.mcpReq (the same field multi-round-trip requests use).
    const inputResponses = (inParams ?? (ctx as { mcpReq?: { inputResponses?: Record<string, unknown> } })?.mcpReq?.inputResponses ?? {}) as Record<string, unknown>;
    const row = await findRun(env, who, taskId);
    // The answer must come from the same company (findRun) AND the same person who started the task.
    if (row.started_by !== who.userId) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this task can answer it.");
    const ask = row.status === "running" ? row.input_request : null;
    const response = ask ? (inputResponses[ask.key] as { action?: string; content?: { confirm?: unknown } } | undefined) : undefined;
    if (!ask || !response) return {}; // unknown or already-answered keys are ignored, as the extension says
    const answer: SizeAnswer = { user_id: who.userId, org_id: who.orgId, confirmed: response.action === "accept" && response.content?.confirm === true };
    try {
      await (await env.SALES_REPORT.get(taskId)).sendEvent({ type: "size-answer", payload: answer });
    } catch (err) {
      console.error("tasks/update: could not reach the workflow", (err as Error).name);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not pass the answer on. Try again in a few seconds.");
    }
    return {};
  });

  raw.setRequestHandler("tasks/cancel", { params: z.object({ taskId: z.string() }).passthrough() }, async ({ taskId }) => {
    const row = await findRun(env, who, taskId);
    if (row.started_by !== who.userId && who.role !== "admin") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this task, or a company admin, can cancel it.");
    }
    if (isTerminal(row)) return {}; // already finished: a terminal task never changes
    try {
      await (await env.SALES_REPORT.get(taskId)).terminate();
    } catch {
      // already ended on its own: the row update below still records the cancellation
    }
    await forTenant(env, who, (q) => q(
      `UPDATE sales_reports SET status = 'cancelled', refused_reason = $3, input_request = NULL, current_step = 'cancelled', updated_at = now()
        WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
      [who.orgId, taskId, `Cancelled by ${row.started_by === who.userId ? "the person who started it" : "a company admin"}.`]));
    return {};
  });

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Build a sales report in the background: totals by month, top products and top customers (default: the last 12 full months; " +
        `up to ${Math.floor(MAX_TASK_DAYS / 366)} years). In apps that support MCP Tasks this returns a task the app follows by itself; a period longer ` +
        "than a year asks the user to confirm first. In other apps it returns a run id: then call get_report_status with it until it is built.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional().describe("First day, YYYY-MM-DD. Leave out with `to` for the last 12 full months."),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional().describe("Last day, YYYY-MM-DD"),
      }),
    },
    async ({ from, to }, ctx) => {
      const period = from && to ? { from, to } : from || to ? null : defaultPeriod();
      if (!period) return fail("Give both from and to, or neither (for the last 12 full months).");
      if (Number.isNaN(Date.parse(period.from)) || Number.isNaN(Date.parse(period.to))) return fail("Use real dates, YYYY-MM-DD.");
      if (period.from > period.to) return fail(`from (${period.from}) is after to (${period.to}). Swap them and call again.`);
      const span = Math.round((Date.parse(period.to) - Date.parse(period.from)) / 86_400_000) + 1;
      const tasks = clientSupportsTasks(ctx);
      if (span > MAX_TASK_DAYS) return fail(`A report covers at most ${MAX_TASK_DAYS} days. Pick a shorter period.`);
      // Without Tasks there's no way to ask the size question mid-run, so keep to one year there.
      if (!tasks && span > MAX_DAYS) return fail(`This app can't confirm a report longer than a year. Pick at most ${MAX_DAYS} days, or start one report per year.`);
      const started = await startReport(env, who, period);
      if ("error" in started) return fail(started.error);
      if (!tasks) {
        return {
          content: [{ type: "text", text: `Report ${started.run_id} started for ${period.from} to ${period.to}. Call get_report_status with this id to follow it.` }],
          structuredContent: { run_id: started.run_id, ...period },
        };
      }
      const now = new Date().toISOString();
      // CreateTaskResult. The SDK passes a tools/call result with its own resultType straight through.
      return {
        resultType: "task",
        taskId: started.run_id,
        status: "working",
        statusMessage: `Started: ${period.from} to ${period.to}.`,
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: POLL_MS,
      } as unknown as { content: [] };
    },
  );
}
