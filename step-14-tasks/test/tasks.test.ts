import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { addMember, callTool, removeMember, rpc2026 } from "./helpers";
import type { Caller as Identity } from "../src/index";

// Step 14: the report Workflow as an MCP task. "demo" has 243 orders from Dec 2025 to Nov 2026.
const YEAR = { from: "2025-12-01", to: "2026-11-30" };
const LONG = { from: "2025-06-01", to: "2026-11-30" }; // 18 months: needs the user's go-ahead
const tia: Identity = { userId: "tia", orgId: "demo", role: "member" };
const tom: Identity = { userId: "tom", orgId: "demo", role: "member" };
const boss: Identity = { userId: "boss", orgId: "demo", role: "admin" };
const eve: Identity = { userId: "eve", orgId: "task-other-co", role: "admin" };

beforeAll(async () => {
  await addMember("demo", "tia", "member");
  await addMember("demo", "tom", "member");
  await addMember("demo", "boss", "admin");
  await addMember("task-other-co", "eve", "admin");
});

async function startTask(args: Record<string, unknown>, who: Identity = tia) {
  const r = await rpc2026("tools/call", { name: "generate_sales_report", arguments: args }, who);
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  expect(r.result.resultType).toBe("task");
  return r.result;
}

async function pollTask(taskId: string, want: string[], who: Identity = tia, seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) {
    const r = await rpc2026("tasks/get", { taskId }, who);
    if (r.error) throw new Error(JSON.stringify(r.error));
    if (want.includes(r.result.status)) return r.result;
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`task ${taskId} never reached ${want}: ${JSON.stringify((await rpc2026("tasks/get", { taskId }, who)).result)}`);
}

describe("Tasks extension", () => {
  it("is advertised in server/discover", async () => {
    const r = await rpc2026("server/discover", {});
    expect(r.result.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
  });

  it("returns a task handle at once, then tasks/get shows it working and finally the saved report", async () => {
    const created = await startTask(YEAR);
    expect(created).toMatchObject({ status: "working", pollIntervalMs: expect.any(Number), ttlMs: expect.any(Number) });
    expect(created.taskId).toMatch(/^rpt_/);
    const first = await rpc2026("tasks/get", { taskId: created.taskId });
    expect(first.result.resultType).toBe("complete");
    expect(typeof first.result.statusMessage).toBe("string"); // the current step, as progress
    const done = await pollTask(created.taskId, ["completed"]);
    expect(done.result.structuredContent.total.orders).toBe(243);
    expect(done.result.content[0].text).toContain("awaiting_approval");
  });

  it("falls back to a run id for clients without Tasks, and get_report_status still works", async () => {
    const r = await rpc2026("tools/call", { name: "generate_sales_report", arguments: YEAR }, tia, false);
    expect(r.result.resultType).toBe("complete");
    const run_id = r.result.structuredContent.run_id;
    expect(run_id).toMatch(/^rpt_/);
    expect((await callTool("get_report_status", { run_id }, tia)).isError).toBeFalsy();
    // and without Tasks there is no way to ask the size question, so more than a year is refused
    const long = await rpc2026("tools/call", { name: "generate_sales_report", arguments: LONG }, tia, false);
    expect(long.result.isError).toBe(true);
  });
});

describe("input_required", () => {
  it("asks before a report over a year, and continues when the user says yes", async () => {
    const { taskId } = await startTask(LONG);
    const asking = await pollTask(taskId, ["input_required"]);
    const ask = asking.inputRequests.confirm_size;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.message).toMatch(/18 months .* 243 orders/);
    expect(ask.params.requestedSchema.required).toEqual(["confirm"]);
    expect((await rpc2026("tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } } }, tia)).error).toBeUndefined();
    const done = await pollTask(taskId, ["completed"]);
    expect(done.result.structuredContent.period).toEqual(LONG);
  });

  it("cancels when the user says no", async () => {
    const { taskId } = await startTask(LONG);
    await pollTask(taskId, ["input_required"]);
    expect((await rpc2026("tasks/update", { taskId, inputResponses: { confirm_size: { action: "decline" } } }, tia)).error).toBeUndefined();
    const r = await pollTask(taskId, ["cancelled"]);
    expect(r.statusMessage).toContain("chose not to");
  });

  it("only the person who started the task can answer it", async () => {
    const { taskId } = await startTask(LONG);
    await pollTask(taskId, ["input_required"]);
    const r = await rpc2026("tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } } }, tom);
    expect(r.error?.message).toContain("Only the person who started");
    expect((await rpc2026("tasks/get", { taskId })).result.status).toBe("input_required");
  });

  it("a user removed while the task waits: the answer doesn't continue it, the task is cancelled with a reason", async () => {
    await addMember("demo", "rex", "member");
    const rex: Identity = { userId: "rex", orgId: "demo", role: "member" };
    const { taskId } = await startTask(LONG, rex);
    await pollTask(taskId, ["input_required"], rex);
    await removeMember("demo", "rex");
    // (In production the /mcp gate already refuses Rex's next request. Here the answer still reaches the
    // Workflow, which re-checks membership itself before going on.)
    await rpc2026("tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } } }, rex);
    const r = await pollTask(taskId, ["cancelled", "completed"], boss);
    expect(r.status).toBe("cancelled");
    expect(r.statusMessage).toContain("removed from the company");
  });
});

describe("cancellation and tenant isolation", () => {
  it("tasks/cancel terminates the Workflow run", async () => {
    const { taskId } = await startTask(LONG);
    await pollTask(taskId, ["input_required"]);
    expect((await rpc2026("tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await rpc2026("tasks/get", { taskId })).result.status).toBe("cancelled");
    const instance = await env.SALES_REPORT.get(taskId);
    for (let i = 0; i < 40 && (await instance.status()).status !== "terminated"; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await instance.status()).status).toBe("terminated");
  });

  it("a task id from another company is refused by tasks/get, tasks/update and tasks/cancel", async () => {
    const { taskId } = await startTask(LONG);
    await pollTask(taskId, ["input_required"]);
    for (const [method, params] of [["tasks/get", { taskId }], ["tasks/cancel", { taskId }],
      ["tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } } }]] as const) {
      const r = await rpc2026(method, params, eve);
      expect(r.error?.message, method).toContain("not found");
    }
    expect((await rpc2026("tasks/get", { taskId })).result.status).toBe("input_required"); // untouched
  });

  it("another member can't cancel someone's task, but an admin can", async () => {
    const { taskId } = await startTask(LONG);
    await pollTask(taskId, ["input_required"]);
    expect((await rpc2026("tasks/cancel", { taskId }, tom)).error?.message).toContain("Only the person");
    expect((await rpc2026("tasks/cancel", { taskId }, boss)).error).toBeUndefined();
    expect((await rpc2026("tasks/get", { taskId })).result.status).toBe("cancelled");
  });

  it("a made-up task id reads as not found", async () => {
    expect((await rpc2026("tasks/get", { taskId: "rpt_doesnotexist000" })).error?.message).toContain("not found");
  });
});
