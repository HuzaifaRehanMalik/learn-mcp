import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { asOwner, callTool, rpc, seedCompanyFromDemo } from "./helpers";
import { DRAFT_TTL_MS, userState, userStateName, UserState, type Draft } from "../src/user-state";
import type { Caller as Identity } from "../src/index";

// Step 11: the draft order and the rate limit, both kept in the user's UserState Durable Object.
const ORG_A = "draft-co-a";
const ORG_B = "draft-co-b";
let n = 0;
// A fresh user for each test, so one test's draft or call count never leaks into the next.
const fresh = (orgId = ORG_A, role = "admin"): Identity => ({ userId: `drafter${++n}`, orgId, role });

const ayesha = async (orgId: string) =>
  (await asOwner<{ email: string }>(orgId, "SELECT email FROM customers WHERE org_id = $1 AND name = 'Ayesha Khan'", [orgId]))[0].email;
const product = async (orgId: string, k = 0) =>
  (await asOwner<{ name: string }>(orgId, "SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1 OFFSET $2", [orgId, k]))[0].name;
const orderCount = async (orgId: string) =>
  (await asOwner<{ n: number }>(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0].n;

beforeAll(async () => {
  await seedCompanyFromDemo(ORG_A);
  await seedCompanyFromDemo(ORG_B);
});

describe("draft order over several calls", () => {
  it("builds a draft over three messages, then submit_draft creates the order and empties the draft", async () => {
    const me = fresh();
    const [email, pen, other] = [await ayesha(ORG_A), await product(ORG_A, 0), await product(ORG_A, 1)];
    expect((await callTool("add_to_draft", { customer_email: email }, me)).isError).toBeFalsy();
    expect((await callTool("add_to_draft", { items: [{ product: pen, quantity: 3 }] }, me)).isError).toBeFalsy();
    // same product again, typed in lower case: one line with the quantities added up
    const third = await callTool("add_to_draft", { items: [{ product: pen.toLowerCase(), quantity: 2 }, { product: other, quantity: 1 }] }, me);
    expect(third.structuredContent.lines.map((l: any) => [l.product, l.quantity])).toEqual([[pen, 5], [other, 1]]);

    const view = await callTool("view_draft", {}, me);
    expect(view.structuredContent.customer).toBe("Ayesha Khan");
    expect(view.structuredContent.estimated_total).toBeGreaterThan(0);

    const before = await orderCount(ORG_A);
    const submitted = await callTool("submit_draft", {}, me);
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent.order_id).toMatch(/^SO-\d+$/);
    expect(submitted.structuredContent.total).toBeCloseTo(view.structuredContent.estimated_total, 2);
    expect(await orderCount(ORG_A)).toBe(before + 1);
    expect((await callTool("view_draft", {}, me)).structuredContent.lines).toEqual([]);
  });

  it("keeps the draft when submit fails, and creates nothing", async () => {
    const me = fresh();
    await callTool("add_to_draft", { items: [{ product: await product(ORG_A), quantity: 1 }] }, me);
    const before = await orderCount(ORG_A);
    const res = await callTool("submit_draft", {}, me); // no customer yet
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("no customer");
    expect(await orderCount(ORG_A)).toBe(before);
    expect((await callTool("view_draft", {}, me)).structuredContent.lines).toHaveLength(1);
  });

  it("refuses an unknown product or customer and changes nothing", async () => {
    const me = fresh();
    const bad = await callTool("add_to_draft", { items: [{ product: "Flux Capacitor", quantity: 1 }] }, me);
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Flux Capacitor");
    const nobody = await callTool("add_to_draft", { customer_email: "nobody@example.com" }, me);
    expect(nobody.isError).toBe(true);
    expect((await callTool("view_draft", {}, me)).structuredContent.lines).toEqual([]);
  });

  it("clear_draft empties it and is safe to repeat", async () => {
    const me = fresh();
    await callTool("add_to_draft", { items: [{ product: await product(ORG_A), quantity: 1 }] }, me);
    expect((await callTool("clear_draft", {}, me)).structuredContent.cleared).toBe(true);
    expect((await callTool("clear_draft", {}, me)).structuredContent.cleared).toBe(false);
  });
});

describe("tenant isolation of UserState", () => {
  it("names each object org:<orgId>:user:<userId>, from the verified identity", () => {
    expect(userStateName({ orgId: ORG_A, userId: "u1" })).toBe(`org:${ORG_A}:user:u1`);
  });

  it("the same user id in two companies never shares an object or a draft", async () => {
    const userId = `same-id-${++n}`;
    const inA: Identity = { userId, orgId: ORG_A, role: "admin" };
    const inB: Identity = { userId, orgId: ORG_B, role: "admin" };
    expect(env.USER_STATE.idFromName(userStateName(inA)).toString()).not.toBe(env.USER_STATE.idFromName(userStateName(inB)).toString());
    await callTool("add_to_draft", { customer_email: await ayesha(ORG_A), items: [{ product: await product(ORG_A), quantity: 7 }] }, inA);
    const seenFromB = await callTool("view_draft", {}, inB);
    expect(seenFromB.structuredContent.lines).toEqual([]);
    expect(seenFromB.structuredContent.customer_email).toBeNull();
    // and submitting in B finds nothing to submit, so no order lands in B from A's draft
    const before = await orderCount(ORG_B);
    expect((await callTool("submit_draft", {}, inB)).isError).toBe(true);
    expect(await orderCount(ORG_B)).toBe(before);
  });

  it("no tool takes a user, company or object name as input", async () => {
    const { result } = await rpc("tools/list");
    for (const tool of result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId", "company", "object_name"]) expect(props).not.toContain(forbidden);
    }
  });
});

describe("per-user rate limit on write tools", () => {
  it("allows 20 write calls a minute, then refuses with a recoverable error that says when to retry", async () => {
    const me = fresh();
    for (let i = 0; i < 20; i++) expect((await callTool("clear_draft", {}, me)).isError).toBeFalsy();
    const refused = await callTool("add_to_draft", { items: [{ product: await product(ORG_A), quantity: 1 }] }, me);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Rate limit reached.*Wait \d+ second/);
    // nothing was changed by the refused call
    expect((await callTool("view_draft", {}, me)).structuredContent.lines).toEqual([]);
    // read tools are never limited
    expect((await callTool("view_draft", {}, me)).isError).toBeFalsy();
    // another user of the same company has their own count
    expect((await callTool("clear_draft", {}, fresh())).isError).toBeFalsy();
  });

  it("counts again once the minute has passed", async () => {
    const me = fresh();
    const stub = userState(env, me);
    await runInDurableObject(stub, async (_o: UserState, state) => {
      await state.storage.put("writes", Array.from({ length: 20 }, () => Date.now() - 61_000));
    });
    expect((await callTool("clear_draft", {}, me)).isError).toBeFalsy();
  });

  // Valid arguments for every write tool. A new write tool must be added here, or the first test fails:
  // that's how we know it is rate limited too.
  const WRITE_ARGS: Record<string, Record<string, unknown>> = {
    create_order: { customer_email: "x@example.com", items: [{ product: "x", quantity: 1 }] },
    add_to_draft: { items: [{ product: "x", quantity: 1 }] },
    clear_draft: {},
    submit_draft: {},
    update_company_settings: { currency: "PKR" },
    update_company_playbook: { monthly_target: 1, product_terms: "x", sign_off_steps: [] },
    invite_member: { email: "x@example.com" },
    remove_member: { email: "x@example.com" },
    add_policy_document: { document_id: "x", text: "1. x" },
    bulk_import_orders: { csv: "customer_email,product,quantity\nx@example.com,x,1" }, // step 12
    start_sales_report: {}, // step 13
    approve_report: { run_id: "rpt_xxxxxxxx" },
    generate_sales_report: {}, // step 14
  };

  it("every tool marked readOnlyHint: false is listed above", async () => {
    const { result } = await rpc("tools/list");
    for (const tool of result.tools) expect(tool.annotations?.readOnlyHint, `${tool.name} must say whether it writes`).toBeTypeOf("boolean");
    const writers = result.tools.filter((t: any) => t.annotations.readOnlyHint === false).map((t: any) => t.name).sort();
    expect(writers).toEqual(Object.keys(WRITE_ARGS).sort());
  });

  it("every write tool checks the limit before it does anything", async () => {
    for (const [tool, args] of Object.entries(WRITE_ARGS)) {
      const me = fresh();
      await runInDurableObject(userState(env, me), async (_o: UserState, state) => {
        await state.storage.put("writes", Array.from({ length: 20 }, () => Date.now()));
      });
      const res = await callTool(tool, args, me);
      expect(res.isError, tool).toBe(true);
      expect(res.content[0].text, tool).toContain("Rate limit reached");
    }
  });
});

describe("alarm clean-up", () => {
  it("clears a draft untouched for 24 hours, and keeps a fresh one", async () => {
    const stale = fresh();
    const recent = fresh();
    for (const who of [stale, recent]) await callTool("add_to_draft", { items: [{ product: await product(ORG_A), quantity: 1 }] }, who);
    await runInDurableObject(userState(env, stale), async (_o: UserState, state) => {
      const d = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...d, updated_at: Date.now() - DRAFT_TTL_MS - 1000 });
    });
    expect(await runDurableObjectAlarm(userState(env, stale))).toBe(true);
    expect((await callTool("view_draft", {}, stale)).structuredContent.lines).toEqual([]);

    // the fresh draft's alarm fires early (forced), sees it was touched recently, keeps it and re-arms
    expect(await runDurableObjectAlarm(userState(env, recent))).toBe(true);
    expect((await callTool("view_draft", {}, recent)).structuredContent.lines).toHaveLength(1);
    const next = await runInDurableObject(userState(env, recent), (_o: UserState, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});
