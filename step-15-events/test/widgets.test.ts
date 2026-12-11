// Step 9: the MCP Apps wiring. Each widget tool points at a ui:// resource, the resource is served with the
// MCP Apps mime type and is self-contained, and the data the widgets get stays inside the caller's company.
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { describe, expect, it } from "vitest";
import { UI } from "../src/widgets";
import type { Caller as Identity } from "../src/index";
import { callTool, rpc } from "./helpers";

const LINKS = { list_orders: UI.ordersTable, get_sales_summary: UI.salesChart, open_order_form: UI.orderForm, get_report_status: UI.taskStatus };

describe("tool to widget linkage", () => {
  it("each widget tool names its ui:// resource (standard key and the older flat key)", async () => {
    const { result } = await rpc("tools/list");
    const tools = result.tools as { name: string; _meta?: Record<string, any> }[];
    for (const [name, uri] of Object.entries(LINKS)) {
      const t = tools.find((x) => x.name === name)!;
      expect(t._meta?.ui?.resourceUri).toBe(uri);
      expect(t._meta?.["ui/resourceUri"]).toBe(uri);
    }
    // Every other tool stays plain text: no widget for its own sake.
    expect(tools.filter((t) => t._meta?.ui).map((t) => t.name).sort()).toEqual(Object.keys(LINKS).sort());
  });

  it("serves each widget as self-contained MCP Apps HTML", async () => {
    const { result } = await rpc("resources/list");
    const listed = (result.resources as { uri: string; mimeType: string }[]).filter((r) => r.uri.startsWith("ui://"));
    expect(listed.map((r) => r.uri).sort()).toEqual(Object.values(UI).sort());
    for (const uri of Object.values(UI)) {
      const read = await rpc("resources/read", { uri });
      const [c] = read.result.contents as { uri: string; mimeType: string; text: string; _meta?: any }[];
      expect(c.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(c.text).toMatch(/^<!doctype html>/i);
      expect(c.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=/); // nothing fetched from outside (the iframe CSP blocks it)
      expect(c._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    }
  });
});

describe("open_order_form", () => {
  it("gives the form the company's own customers and products", async () => {
    const res = await callTool("open_order_form");
    expect(res.isError).toBeFalsy();
    const { customers, products } = res.structuredContent;
    expect(customers.length).toBeGreaterThan(0);
    expect(products.length).toBeGreaterThan(0);
    expect(products[0]).toEqual({ name: expect.any(String), list_price: expect.any(Number) });
    expect(res.content[0].text).toContain("don't call create_order");
  });

  it("gives another company nothing of the demo company's", async () => {
    const outsider: Identity = { userId: "eve", orgId: "no-such-company", role: "member" };
    const res = await callTool("open_order_form", {}, outsider);
    expect(res.structuredContent).toEqual({ customers: [], products: [] });
  });
});

describe("what the widgets call back through the host", () => {
  it("Show more: list_orders with the same filters and the cursor continues the list", async () => {
    const first = await callTool("list_orders", { limit: 5 });
    const next = await callTool("list_orders", { limit: 5, cursor: first.structuredContent.next_cursor });
    const ids = [...first.structuredContent.orders, ...next.structuredContent.orders].map((o: { order_id: string }) => o.order_id);
    expect(new Set(ids).size).toBe(10);
  });

  it("regroup: get_sales_summary answers each group_by the chart offers", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const res = await callTool("get_sales_summary", { group_by });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.group_by).toBe(group_by);
    }
  });
});
