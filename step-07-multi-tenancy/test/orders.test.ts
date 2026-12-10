import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { asOwner, callTool } from "./helpers";
import { forTenant } from "../src/db";
import type { Caller as Identity } from "../src/index";

// create_order writes, so it writes into its own company, never into "demo" that the read tests check.
const WRITER = "writer-co";
const writer: Identity = { userId: "wendy", orgId: WRITER, role: "admin" };

beforeAll(async () => {
  // Give writer-co a copy of the demo catalog and customers (no orders), the way db/seed.mjs does.
  for (const [table, cols] of [
    ["categories", "category_id, name"],
    ["products", "product_id, category_id, name, list_price"],
    ["customers", "customer_id, name, email, city"],
  ]) {
    const rows = await asOwner("demo", `SELECT ${cols} FROM ${table} WHERE org_id = 'demo'`);
    await asOwner(WRITER,
      `INSERT INTO ${table} (org_id, ${cols})
       SELECT $1, ${cols} FROM jsonb_populate_recordset(NULL::${table}, $2::jsonb) ON CONFLICT DO NOTHING`,
      [WRITER, JSON.stringify(rows)]);
  }
});

const orderCount = async (orgId: string) =>
  (await asOwner<{ n: number }>(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0].n;

describe("list_orders", () => {
  it("pages through every order once, newest first, with a cursor", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let first: any;
    let pages = 0;
    do {
      const res = await callTool("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      expect(res.isError).toBeFalsy();
      first ??= res.structuredContent;
      seen.push(...res.structuredContent.orders.map((o: { order_id: string }) => o.order_id));
      cursor = res.structuredContent.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(new Set(seen).size).toBe(seen.length); // no order twice
    expect(seen.length).toBe(first.matching_orders); // and none missing
    expect(seen.length).toBe(await orderCount("demo"));
    expect(first.orders[0].order_date >= first.orders.at(-1).order_date).toBe(true);
  });

  it("filters by customer, product and date, and summarizes what matches", async () => {
    const res = await callTool("list_orders",
      { customer: "ayesha", product: "gel pen", from: "2026-01-01", to: "2026-12-31", limit: 5 });
    const { orders, matching_orders } = res.structuredContent;
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.length).toBeLessThanOrEqual(5);
    expect(matching_orders).toBeGreaterThanOrEqual(orders.length);
    for (const o of orders) {
      expect(o.customer).toBe("Ayesha Khan");
      expect(o.order_date >= "2026-01-01").toBe(true);
    }
  });

  it("refuses a made-up cursor with a recoverable error", async () => {
    const res = await callTool("list_orders", { cursor: "not-a-cursor" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("without a cursor");
  });
});

describe("get_sales_summary", () => {
  it("monthly totals match answer_business_question, and the grand total matches the months", async () => {
    const summary = await callTool("get_sales_summary", { group_by: "month" });
    const fromQuestions = await callTool("answer_business_question", { question: "monthly_revenue" });
    expect(summary.structuredContent.groups.map((g: any) => [g.key, g.revenue]))
      .toEqual(fromQuestions.structuredContent.rows.map((r: any) => [r.month, r.revenue]));
    const sum = summary.structuredContent.groups.reduce((s: number, g: any) => s + g.revenue, 0);
    expect(summary.structuredContent.total.revenue).toBeCloseTo(sum, 2);
  });

  it("ranks products by revenue and says how many groups there are", async () => {
    const res = await callTool("get_sales_summary", { group_by: "product", limit: 3 });
    const { groups, groups_total } = res.structuredContent;
    expect(groups).toHaveLength(3);
    expect(groups_total).toBeGreaterThan(3);
    expect(groups[0].revenue).toBeGreaterThanOrEqual(groups[1].revenue);
  });
});

describe("create_order", () => {
  it("saves the order and its lines at today's list price, and list_orders finds it", async () => {
    const [pen] = await asOwner<{ list_price: string }>(WRITER,
      "SELECT list_price FROM products WHERE org_id = $1 AND name = 'Gel Pen Blue'", [WRITER]);
    const res = await callTool("create_order", {
      customer_email: "ayesha@karachifoods.pk",
      items: [{ product: "gel pen blue", quantity: 10 }, { product: "Stapler", quantity: 1 }],
      order_date: "2026-11-20",
    }, writer);
    expect(res.isError).toBeFalsy();
    const order = res.structuredContent;
    expect(order.order_id).toMatch(/^SO-\d+$/);
    expect(order.customer).toBe("Ayesha Khan");
    expect(order.lines.find((l: any) => l.product === "Gel Pen Blue")).toEqual(
      { product: "Gel Pen Blue", quantity: 10, unit_price: Number(pen.list_price), line_total: Math.round(10 * Number(pen.list_price) * 100) / 100 });
    const listed = await callTool("list_orders", { from: "2026-11-20", to: "2026-11-20", limit: 50 }, writer);
    expect(listed.structuredContent.orders.map((o: any) => o.order_id)).toContain(order.order_id);

    const next = await callTool("create_order",
      { customer_email: "ayesha@karachifoods.pk", items: [{ product: "Stapler", quantity: 2 }], order_date: "2026-11-20" }, writer);
    expect(Number(next.structuredContent.order_id.slice(3))).toBe(Number(order.order_id.slice(3)) + 1);
  });

  it("rejects bad input with a clear error and saves nothing", async () => {
    const before = await orderCount(WRITER);
    const cases: [Record<string, unknown>, string | null][] = [
      [{ customer_email: "nobody@nowhere.test", items: [{ product: "Stapler", quantity: 1 }] }, "No customer with email"],
      [{ customer_email: "ayesha@karachifoods.pk", items: [{ product: "Flying Car", quantity: 1 }] }, "No product named \"Flying Car\""],
      [{ customer_email: "ayesha@karachifoods.pk", items: [{ product: "Stapler", quantity: 1 }, { product: "stapler", quantity: 2 }] }, "Each product may appear once"],
      [{ customer_email: "not-an-email", items: [{ product: "Stapler", quantity: 1 }] }, null],
      [{ customer_email: "ayesha@karachifoods.pk", items: [{ product: "Stapler", quantity: 0 }] }, null],
      [{ customer_email: "ayesha@karachifoods.pk", items: [] }, null],
      [{ customer_email: "ayesha@karachifoods.pk", items: [{ product: "Stapler", quantity: 1 }], order_date: "2026-02-30" }, null],
    ];
    for (const [args, message] of cases) {
      const res = await callTool("create_order", args, writer);
      expect(res.isError, JSON.stringify(args)).toBe(true);
      if (message) expect(res.content[0].text).toContain(message);
    }
    expect(await orderCount(WRITER)).toBe(before);
  });

  it("is all-or-nothing: if anything fails after the order row is written, the order row is gone too", async () => {
    const before = await orderCount(WRITER);
    await expect(forTenant(env, WRITER, async (q) => {
      await q("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-HALF', 1, '2026-11-21')", [WRITER]);
      await q("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-HALF', 1, 0, 1)", [WRITER]); // quantity 0 breaks a CHECK
    })).rejects.toThrow();
    expect(await orderCount(WRITER)).toBe(before);
  });

  it("can't write into the demo company even when the same customer exists there", async () => {
    const before = await orderCount("demo");
    await callTool("create_order", { customer_email: "ayesha@karachifoods.pk", items: [{ product: "Stapler", quantity: 1 }], order_date: "2026-11-20" }, writer);
    expect(await orderCount("demo")).toBe(before);
  });
});
