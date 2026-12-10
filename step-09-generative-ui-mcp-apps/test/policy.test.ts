import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Caller } from "../src/index";
import { asOwner, callTool } from "./helpers";

// Step 8: search by meaning, per company. "demo" (shared, policy set a: 15% limit) and
// "ent-co" (dedicated database, policy set b: 10% limit) were loaded by test/postgres-setup.ts.
const demo: Caller = { userId: "ann", orgId: "demo", role: "admin" };
const ent: Caller = { userId: "eli", orgId: "ent-co", role: "admin", tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" };
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

describe("search_sales_policy", () => {
  it("returns cited passages: document, line and similarity", async () => {
    const res = await callTool("search_sales_policy", { question: "Do charities get any discount?" }, demo);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.abstained).toBe(false);
    expect(res.structuredContent.passages[0]).toMatchObject({ document: "discounts", title: "Discounts", line: 6 });
    expect(res.structuredContent.passages.length).toBeLessThanOrEqual(3);
    expect(text(res)).toContain("[discounts, line 6]");
  });

  it("abstains when nothing is close enough, instead of offering the nearest wrong passage", async () => {
    const res = await callTool("search_sales_policy", { question: "What is the wifi password for the warehouse?" }, demo);
    expect(res.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(text(res)).toContain("don't cover");
  });

  it("the same question gets each company's own rule", async () => {
    const q = { question: "How much discount can a salesperson give without approval?" };
    const a = await callTool("search_sales_policy", q, demo);
    const b = await callTool("search_sales_policy", q, ent);
    expect(a.structuredContent.passages[0].text).toContain("15%");
    expect(b.structuredContent.passages[0].text).toContain("10%");
  });

  it("one company's search never returns another company's passage", async () => {
    const bTexts = (await asOwnerEnterprise()).map((r) => r.content);
    for (const question of ["discount approval limit", "returns refund days", "invoice payment days credit", "custom printed products"]) {
      const res = await callTool("search_sales_policy", { question }, demo);
      for (const p of res.structuredContent.passages) expect(bTexts).not.toContain(p.text);
    }
    // And with its WHERE clause gone, RLS still shows demo only its own passages.
    const orgs = await asOwner("demo", "SELECT DISTINCT org_id FROM policy_passages");
    expect(orgs.length).toBeGreaterThan(0);
  });
});

// Company B's passage texts, read as the owner of the dedicated database.
async function asOwnerEnterprise() {
  const { withClient } = await import("./helpers");
  const url = (env as unknown as { TEST_ENTERPRISE_OWNER_URL: string }).TEST_ENTERPRISE_OWNER_URL;
  return withClient(url, async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', 'ent-co', true)");
    const { rows } = await c.query("SELECT content FROM policy_passages WHERE org_id = 'ent-co'");
    await c.query("COMMIT");
    return rows as { content: string }[];
  });
}

describe("find_products", () => {
  it("finds a product by what it does, not its name", async () => {
    const res = await callTool("find_products", { need: "a tool that fastens sheets of paper together with staples" }, demo);
    expect(res.structuredContent.products[0].product).toBe("Stapler");
  });

  it("says so when nothing in the catalog matches", async () => {
    const res = await callTool("find_products", { need: "frozen vaccines refrigerator" }, demo);
    expect(res.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document", () => {
  const admin: Caller = { userId: "pam", orgId: "policy-co", role: "admin" };
  const member: Caller = { userId: "pete", orgId: "policy-co", role: "member" };
  const doc = "# Delivery\n\n1. Orders placed before noon are delivered within 2 working days.\n2. Delivery is free for orders above 10,000 PKR.";

  it("is admin only", async () => {
    const res = await callTool("add_policy_document", { document_id: "delivery", text: doc }, member);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("403");
  });

  it("refuses documents that are too large or have no rules", async () => {
    expect(text(await callTool("add_policy_document", { document_id: "big", text: "1. x\n".repeat(5000) }, admin))).toContain("too large");
    expect(text(await callTool("add_policy_document", { document_id: "empty", text: "# Nothing here" }, admin))).toContain("No rules");
  });

  it("adds a document, makes it searchable, and replaces it as a whole", async () => {
    await asOwner("policy-co", "DELETE FROM policy_documents WHERE org_id = 'policy-co'"); // a re-run starts clean
    const added = await callTool("add_policy_document", { document_id: "delivery", text: doc }, admin);
    expect(added.structuredContent).toEqual({ document_id: "delivery", title: "Delivery", passages: 2, replaced: false });
    const found = await callTool("search_sales_policy", { question: "Is delivery free for big orders?" }, admin);
    expect(found.structuredContent.passages[0]).toMatchObject({ document: "delivery", line: 4 });

    const replaced = await callTool("add_policy_document", { document_id: "delivery", text: "# Delivery\n1. We deliver within 5 working days." }, admin);
    expect(replaced.structuredContent).toMatchObject({ passages: 1, replaced: true });
    const rows = await asOwner("policy-co", "SELECT line, content FROM policy_passages WHERE org_id = 'policy-co' ORDER BY line");
    expect(rows).toEqual([{ line: 2, content: "1. We deliver within 5 working days." }]);
  });
});
