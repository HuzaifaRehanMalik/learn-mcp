import { describe, expect, it } from "vitest";
import { asOwner, callTool, rpc } from "./helpers";
import type { Caller as Identity } from "../src/index";

// A company with no sales rows. It must never see the demo company's data.
const outsider: Identity = { userId: "eve", orgId: "no-such-company", role: "admin" };

const QUESTIONS = [
  "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
  "average_order_value", "orders_per_customer", "products_never_sold", "sale_price_vs_list_price", "largest_orders",
];

const WRITERS = ["add_policy_document", "create_order", "invite_member", "remove_member", "update_company_playbook", "update_company_settings", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report"];

it("lists the step 15 tools, and only the write tools write", async () => {
  const { result } = await rpc("tools/list");
  const tools = result.tools as { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
  expect(tools.map((t) => t.name).sort()).toEqual([
    "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "clear_draft", "compare_designs",
    "create_order", "describe_schema", "find_products", "generate_sales_report", "get_company_settings", "get_import_status", "get_order", "get_report_status", "get_sales_summary", "invite_member", "list_company_members", "list_my_companies",
    "list_orders", "list_recent_events", "open_order_form", "remove_member", "search_sales_policy", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings",
    "view_draft",
  ]);
  for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(!WRITERS.includes(t.name));
  // remove_member destroys a membership; add_policy_document and update_company_playbook overwrite what was there;
  // clear_draft throws the draft away (step 11).
  expect(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort()).toEqual(["add_policy_document", "clear_draft", "remove_member", "update_company_playbook"]);
});

it("describe_schema shows the five tables, each keyed by company", async () => {
  const res = await callTool("describe_schema");
  expect(res.isError).toBeFalsy();
  const tables = res.structuredContent.tables as { name: string; keys: string[] }[];
  expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
  for (const t of tables) expect(t.keys.find((k) => k.startsWith("PRIMARY KEY"))).toMatch(/^PRIMARY KEY \(org_id, /);
  const items = tables.find((t) => t.name === "order_items")!;
  expect(items.keys).toContain("FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, product_id)");
});

describe("answer_business_question", () => {
  it.each(QUESTIONS)("answers %s for the demo company", async (question) => {
    const res = await callTool("answer_business_question", { question });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.rows.length).toBeGreaterThan(0);
  });

  it("monthly revenue adds up to the same total worked out a different way", async () => {
    const res = await callTool("answer_business_question", { question: "monthly_revenue" });
    const sum = res.structuredContent.rows.reduce((s: number, r: { revenue: number }) => s + r.revenue, 0);
    // Independent check straight from the line items, without the orders join or the month grouping.
    const [check] = await asOwner<{ total: string }>("demo",
      "SELECT sum(quantity * unit_price) AS total FROM order_items WHERE org_id = 'demo'");
    expect(sum).toBeCloseTo(Number(check.total), 2);
    expect(res.structuredContent.rows).toHaveLength(12); // Dec 2025 to Nov 2026
  });

  it("filters by date range and honours the limit", async () => {
    const res = await callTool("answer_business_question",
      { question: "best_customers", from: "2026-11-01", to: "2026-11-30", limit: 3 });
    expect(res.structuredContent.rows).toHaveLength(3);
    const lateOrders = await callTool("answer_business_question",
      { question: "largest_orders", from: "2026-11-01", to: "2026-11-30", limit: 50 });
    for (const r of lateOrders.structuredContent.rows) expect(r.order_date >= "2026-11-01").toBe(true);
  });

  it("finds the product no flat row could hold", async () => {
    const res = await callTool("answer_business_question", { question: "products_never_sold" });
    expect(res.structuredContent.rows.map((r: { product: string }) => r.product)).toEqual(["Desk Organizer"]);
  });

  it("rejects a question that is not on the list, so the model can't send SQL", async () => {
    const res = await callTool("answer_business_question", { question: "SELECT * FROM customers" });
    expect(res.isError).toBe(true);
  });

  it("another company sees none of the demo company's sales", async () => {
    for (const question of ["best_customers", "monthly_revenue", "largest_orders"]) {
      const res = await callTool("answer_business_question", { question }, outsider);
      expect(res.structuredContent.rows).toEqual([]);
    }
  });
});

describe("compare_designs", () => {
  it("shows Ayesha's two cities in the flat sheet and one in customers", async () => {
    const res = await callTool("compare_designs", { question: "customer_cities" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.flat).toEqual([
      { customer: "Ayesha Khan", email: "ayesha@karachifoods.pk", cities: ["Islamabad", "Lahore"] },
    ]);
    expect(res.structuredContent.normalized).toEqual([
      { customer: "Ayesha Khan", email: "ayesha@karachifoods.pk", city: "Islamabad" },
    ]);
  });

  it("explains why the flat revenue total comes up short", async () => {
    const res = await callTool("compare_designs", { question: "revenue_by_city" });
    expect(res.structuredContent.anomalies[1]).toContain("3 flat row(s) hold several products in one cell");
  });

  it("separates the catalog price from the price paid", async () => {
    const res = await callTool("compare_designs", { question: "product_prices" });
    const pen = res.structuredContent.normalized.find((r: { product: string }) => r.product === "Gel Pen Blue");
    expect(pen).toEqual({ product: "Gel Pen Blue", list_price: 1.32, sale_prices: [1.2, 1.32] });
  });
});
