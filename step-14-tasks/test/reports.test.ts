import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { addMember, asOwner, callTool, removeMember } from "./helpers";
import { defaultPeriod, mergeTotals, PAGE_SIZE, type Approval } from "../src/reports";
import type { Caller as Identity } from "../src/index";

// Step 13: the generate-sales-report Workflow. "demo" has 243 orders from Dec 2025 to Nov 2026, so a
// full-year report reads two pages of 200.
const YEAR = { from: "2025-12-01", to: "2026-11-30" };
const ada: Identity = { userId: "ada", orgId: "demo", role: "admin" }; // starts and approves
const max: Identity = { userId: "max", orgId: "demo", role: "member" };
const eve: Identity = { userId: "eve", orgId: "report-other-co", role: "admin" }; // another company

beforeAll(async () => {
  await addMember("demo", "ada", "admin");
  await addMember("demo", "max", "member");
  await addMember("report-other-co", "eve", "admin");
});

async function waitFor(run_id: string, who: Identity, want: string[], seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) {
    const r = await callTool("get_report_status", { run_id }, who);
    if (want.includes(r.structuredContent?.report_status)) return r;
    await new Promise((res) => setTimeout(res, 250));
  }
  const last = await callTool("get_report_status", { run_id }, who);
  throw new Error(`run ${run_id} is ${JSON.stringify(last.structuredContent)} after ${seconds}s, wanted ${want}`);
}

async function start(who: Identity, period = YEAR) {
  const r = await callTool("start_sales_report", period, who);
  expect(r.isError, r.content[0].text).toBeFalsy();
  return r.structuredContent.run_id as string;
}

describe("totals", () => {
  it("merges pages exactly, in cents", () => {
    const s = mergeTotals("2026-01-01", "2026-01-31", [
      { months: { "2026-01": { orders: 1, units: 3, revenue: 10 } }, products: { Pen: { units: 3, revenue: 10 } }, customers: { A: { orders: 1, revenue: 10 } } },
      { months: { "2026-01": { orders: 2, units: 1, revenue: 20 } }, products: { Pen: { units: 1, revenue: 20 } }, customers: { B: { orders: 2, revenue: 20 } } },
    ]);
    expect(s.total).toEqual({ orders: 3, units: 4, revenue: 0.3 });
    expect(s.top_customers.map((c) => c.customer)).toEqual(["B", "A"]);
  });

  it("defaults to the last 12 full months", () => {
    expect(defaultPeriod(new Date("2026-12-11T00:00:00Z"))).toEqual({ from: "2025-12-01", to: "2026-11-30" });
  });
});

describe("generate_sales_report end to end", () => {
  it("builds a year in pages, matches the database's own totals, waits for approval, then publishes", async () => {
    expect(PAGE_SIZE).toBeLessThan(243); // so this run really pages
    const run_id = await start(ada);
    const built = await waitFor(run_id, ada, ["awaiting_approval"]);
    // Cloudflare reports "waiting" while the instance sleeps in step.waitForEvent; the local engine says "running".
    expect(["waiting", "running"]).toContain(built.structuredContent.workflow_status);
    const report = built.structuredContent.report;
    const check = await callTool("answer_business_question", { question: "average_order_value", ...YEAR }, ada);
    expect(report.total.orders).toBe(check.structuredContent.rows[0].orders);
    expect(report.total.revenue).toBeCloseTo(check.structuredContent.rows[0].revenue, 2);
    expect(report.by_month).toHaveLength(12);

    // a member can't approve; an admin can
    expect((await callTool("approve_report", { run_id }, max)).content[0].text).toContain("403");
    expect((await callTool("approve_report", { run_id }, ada)).isError).toBeFalsy();
    const done = await waitFor(run_id, ada, ["published"]);
    expect(done.structuredContent.workflow_status).toBe("complete");
    const [row] = await asOwner<{ approved_by: string }>("demo", "SELECT approved_by FROM sales_reports WHERE org_id = 'demo' AND run_id = $1", [run_id]);
    expect(row.approved_by).toBe("ada");
  });

  it("refuses a period longer than a year, or dates the wrong way round", async () => {
    expect((await callTool("start_sales_report", { from: "2025-01-01", to: "2026-06-30" }, ada)).content[0].text).toContain("at most one year");
    expect((await callTool("start_sales_report", { from: "2026-06-30", to: "2026-01-01" }, ada)).isError).toBe(true);
  });

  it("retries a failed step and still finishes", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read page 1" }, new Error("Neon hiccup"), 2); // fails twice, the third try works
    });
    const run_id = await start(ada);
    const built = await waitFor(run_id, ada, ["awaiting_approval"]);
    expect(built.structuredContent.report.total.orders).toBe(243);
  });
});

describe("tenant isolation and authority at run time", () => {
  it("another company can't see or approve a run", async () => {
    const run_id = await start(ada);
    expect((await callTool("get_report_status", { run_id }, eve)).content[0].text).toContain("No report");
    expect((await callTool("approve_report", { run_id }, eve)).content[0].text).toContain("No report");
  });

  it("an approver demoted between approval and publish: the report is not published", async () => {
    await addMember("demo", "dana", "admin");
    const dana: Identity = { userId: "dana", orgId: "demo", role: "admin" };
    const run_id = await start(ada);
    await waitFor(run_id, ada, ["awaiting_approval"]);
    // approve_report already checked Dana was an admin; she is demoted before the publish step runs.
    // (Sending the event by hand here is exactly what approve_report sends after its check.)
    await addMember("demo", "dana", "member");
    await (await env.SALES_REPORT.get(run_id)).sendEvent({ type: "approval", payload: { approver_id: dana.userId, org_id: "demo" } satisfies Approval });
    const r = await waitFor(run_id, ada, ["refused", "published"]);
    expect(r.structuredContent.report_status).toBe("refused");
    expect(r.structuredContent.error).toContain("no longer an admin");
  });

  it("a starter removed while the run waits: the report is not published", async () => {
    await addMember("demo", "sam", "member");
    const sam: Identity = { userId: "sam", orgId: "demo", role: "member" };
    const run_id = await start(sam);
    await waitFor(run_id, sam, ["awaiting_approval"]);
    await removeMember("demo", "sam");
    expect((await callTool("approve_report", { run_id }, ada)).isError).toBeFalsy();
    const r = await waitFor(run_id, ada, ["refused", "published"]);
    expect(r.structuredContent.report_status).toBe("refused");
    expect(r.structuredContent.error).toContain("no longer a member");
  });

  it("an approval event naming another company is refused", async () => {
    const run_id = await start(ada);
    await waitFor(run_id, ada, ["awaiting_approval"]);
    await (await env.SALES_REPORT.get(run_id)).sendEvent({ type: "approval", payload: { approver_id: "eve", org_id: "report-other-co" } satisfies Approval });
    expect((await waitFor(run_id, ada, ["refused", "published"])).structuredContent.report_status).toBe("refused");
  });
});
