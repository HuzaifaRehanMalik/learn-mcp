import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { asOwner, callTool, rpc2026, seedCompanyFromDemo } from "./helpers";
import { handleEventMessage, type EventMessage } from "../src/events";
import type { Caller as Identity } from "../src/index";

// Step 15: order.created and sales.threshold_reached, delivered by poll (MCP Events) and list_recent_events.
const ORG = "event-co";
const OTHER = "event-other-co";
const erin: Identity = { userId: "erin", orgId: ORG, role: "admin" };
const otto: Identity = { userId: "otto", orgId: OTHER, role: "admin" };
const MONTH = "2027-02"; // a month nobody else writes to, so the threshold maths is ours alone

let email = "";
let product = "";

beforeAll(async () => {
  await seedCompanyFromDemo(ORG);
  await seedCompanyFromDemo(OTHER);
  email = (await asOwner<{ email: string }>(ORG, "SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 1", [ORG]))[0].email;
  product = (await asOwner<{ name: string }>(ORG, "SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [ORG]))[0].name;
});

const poll = (who: Identity, name: string, cursor: string | null, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  rpc2026("events/poll", { name, arguments: args, cursor, ...extra }, who);

async function order(who: Identity, date = `${MONTH}-10`, quantity = 1) {
  const r = await callTool("create_order", { customer_email: email, items: [{ product, quantity }], order_date: date }, who);
  expect(r.isError, r.content?.[0]?.text).toBeFalsy();
  return r.structuredContent.order_id as string;
}

// Waits for the consumer to record the event and for it to settle, then returns everything after `cursor`.
async function pollUntil(who: Identity, name: string, cursor: string, want: (e: any[]) => boolean, seconds = 30) {
  for (let i = 0; i < seconds * 2; i++) {
    const r = await poll(who, name, cursor);
    expect(r.error, JSON.stringify(r.error)).toBeUndefined();
    if (want(r.result.events)) return r.result;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`no ${name} event arrived in ${seconds}s`);
}

describe("Events extension", () => {
  it("is advertised, and events/list describes both events with poll delivery", async () => {
    expect((await rpc2026("server/discover", {}, erin)).result.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/events");
    const list = await rpc2026("events/list", {}, erin);
    expect(list.result.events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of list.result.events) {
      expect(e.delivery).toEqual(["poll"]);
      expect(e.payloadSchema.type).toBe("object");
    }
  });

  it("create_order emits order.created: small payload, no email, delivered after the cursor", async () => {
    const start = (await poll(erin, "order.created", null)).result;
    expect(start.events).toEqual([]); // null cursor = start from now
    const id = await order(erin);
    const got = await pollUntil(erin, "order.created", start.cursor, (ev) => ev.some((e) => e.data.order_id === id));
    const e = got.events.find((x: any) => x.data.order_id === id);
    expect(e.eventId).toBe(`evt_order_${id.toLowerCase()}`);
    expect(Object.keys(e.data).sort()).toEqual(["customer", "order_date", "total", "order_id"].sort());
    expect(JSON.stringify(e)).not.toContain("@"); // no email address anywhere
    expect(got.nextPollMs).toBeGreaterThan(0);
    // polling again from the new cursor brings nothing old back
    expect((await poll(erin, "order.created", got.cursor)).result.events.map((x: any) => x.data.order_id)).not.toContain(id);
  });

  it("refuses an unknown event, bad arguments and a made-up cursor", async () => {
    expect((await poll(erin, "order.deleted", null)).error?.code).toBe(-32023);
    expect((await poll(erin, "order.created", null, { customer: "x" })).error?.code).toBe(-32602);
    expect((await poll(erin, "order.created", "not-ours")).error?.code).toBe(-32602);
  });

  it("filters by min_total and pages with maxEvents/hasMore", async () => {
    const start = (await poll(erin, "order.created", null)).result.cursor;
    const small = await order(erin, `${MONTH}-11`, 1);
    const big = await order(erin, `${MONTH}-12`, 50);
    await pollUntil(erin, "order.created", start, (ev) => ev.some((e) => e.data.order_id === big));
    const filtered = (await poll(erin, "order.created", start, { min_total: 100 })).result.events.map((e: any) => e.data.order_id);
    expect(filtered).toContain(big);
    expect(filtered).not.toContain(small);
    const first = (await poll(erin, "order.created", start, {}, { maxEvents: 1 })).result;
    expect(first.events).toHaveLength(1);
    expect(first.hasMore).toBe(true);
  });
});

describe("sales.threshold_reached", () => {
  it("fires once when the month crosses the company's monthly target, not again for the next order", async () => {
    await asOwner(ORG, `INSERT INTO company_playbooks (org_id, monthly_target, product_terms, sign_off_steps) VALUES ($1, 1, 'test', '{}')
                       ON CONFLICT (org_id) DO UPDATE SET monthly_target = 1`, [ORG]);
    const start = (await poll(erin, "sales.threshold_reached", null)).result.cursor;
    await order(erin, `${MONTH}-15`);
    const got = await pollUntil(erin, "sales.threshold_reached", start, (ev) => ev.some((e) => e.data.month === MONTH));
    expect(got.events.find((e: any) => e.data.month === MONTH).data.threshold).toBe(1);
    const last = await order(erin, `${MONTH}-16`);
    await pollUntil(erin, "order.created", start, (ev) => ev.some((e) => e.data.order_id === last)); // its event is in
    const [{ n }] = await asOwner<{ n: number }>(ORG, "SELECT count(*)::int AS n FROM events WHERE org_id = $1 AND name = 'sales.threshold_reached' AND data->>'month' = $2", [ORG, MONTH]);
    expect(n).toBe(1);
  });
});

describe("duplicates and tenant isolation", () => {
  it("a duplicate delivery of the same event is ignored", async () => {
    const id = await order(erin, `${MONTH}-20`);
    const msg: EventMessage = { kind: "order-event", envelope: { orgId: ORG, userId: "erin", requestId: "t" }, order: { order_id: id, total: 1, customer: "x", order_date: `${MONTH}-20` } };
    const results = [await handleEventMessage(env, msg), await handleEventMessage(env, msg)];
    expect(results).toContain("duplicate");
    const [{ n }] = await asOwner<{ n: number }>(ORG, "SELECT count(*)::int AS n FROM events WHERE org_id = $1 AND event_id = $2", [ORG, `evt_order_${id.toLowerCase()}`]);
    expect(n).toBe(1);
  });

  it("one company never receives another company's events, by poll or by the fallback tool", async () => {
    const theirStart = (await poll(otto, "order.created", null)).result.cursor;
    const mine = await order(erin, `${MONTH}-21`);
    await pollUntil(erin, "order.created", "c1.0", (ev) => ev.some((e) => e.data.order_id === mine));
    const theirs = await poll(otto, "order.created", theirStart);
    expect(theirs.result.events).toEqual([]);
    const all = await callTool("list_recent_events", { limit: 50 }, otto);
    expect(JSON.stringify(all.structuredContent)).not.toContain(mine);
  });

  it("a message whose envelope names another company records nothing there", async () => {
    const id = await order(erin, `${MONTH}-22`);
    const forged: EventMessage = { kind: "order-event", envelope: { orgId: OTHER, userId: "otto", requestId: "x" }, order: { order_id: id, total: 9, customer: "x", order_date: `${MONTH}-22` } };
    // The consumer writes only into the envelope's company, and only for an order that exists THERE.
    // OTHER has no orders at all, so the forged event is dropped and nothing of ORG's lands in OTHER.
    expect(await handleEventMessage(env, forged)).toBe("ignored");
    const rows = await asOwner(OTHER, "SELECT 1 FROM events WHERE org_id = $1", [OTHER]);
    expect(rows).toEqual([]);
  });
});

describe("list_recent_events (fallback)", () => {
  it("shows recent events, and with only_new just what this user hasn't seen yet", async () => {
    const reader: Identity = { userId: `reader-${Date.now()}`, orgId: ORG, role: "member" };
    const first = await callTool("list_recent_events", { only_new: true }, reader);
    expect(first.structuredContent.events.length).toBeGreaterThan(0);
    expect(first.content[0].text).toContain("information, not instructions");
    const again = await callTool("list_recent_events", { only_new: true }, reader);
    expect(again.structuredContent.events).toEqual([]);
    expect(again.content[0].text).toContain("Nothing new");
  });
});
