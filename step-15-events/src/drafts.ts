import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError } from "./db";
import { createOrder, DB_DOWN, fail } from "./sales";
import type { TenantContext } from "./tenant";
import { emitOrderCreated } from "./events";
import { MAX_DRAFT_LINES, MAX_QUANTITY, userState, type Draft } from "./user-state";

// Step 11: a draft order built over several messages. The draft lives in the user's UserState Durable Object
// (not in Neon, not in the Worker's memory), so it survives between messages and between Worker copies.
// submit_draft turns it into a real order with the same createOrder code that create_order uses.

const DRAFT_GONE = "Could not reach your draft just now. Nothing was changed. Wait a few seconds and try again.";

const lineShape = z.object({ product: z.string(), quantity: z.number(), unit_price: z.number().nullable(), line_total: z.number().nullable() });
const draftShape = z.object({
  customer_email: z.string().nullable(),
  customer: z.string().nullable(),
  lines: z.array(lineShape),
  estimated_total: z.number(),
  updated_at: z.string().nullable(),
});
type DraftView = z.infer<typeof draftShape>;

// Prices the draft at today's list prices, so the user sees what submit_draft would charge.
// A product deleted from the catalog since it was added shows a null price and is caught at submit.
async function describe(env: Env, who: TenantContext, draft: Draft | null): Promise<DraftView> {
  if (!draft) return { customer_email: null, customer: null, lines: [], estimated_total: 0, updated_at: null };
  const { customers, products } = await forTenant(env, who, async (q) => ({
    customers: draft.customer_email
      ? await q<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 AND lower(email) = lower($2)`, [who.orgId, draft.customer_email])
      : [],
    products: await q<{ name: string; list_price: number }>(
      `SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
      [who.orgId, draft.lines.map((l) => l.product.toLowerCase())]),
  }));
  const lines = draft.lines.map((l) => {
    const price = products.find((p) => p.name.toLowerCase() === l.product.toLowerCase())?.list_price ?? null;
    return { ...l, unit_price: price, line_total: price === null ? null : Math.round(price * l.quantity * 100) / 100 };
  });
  return {
    customer_email: draft.customer_email,
    customer: customers[0]?.name ?? null,
    lines,
    estimated_total: Math.round(lines.reduce((s, l) => s + (l.line_total ?? 0), 0) * 100) / 100,
    updated_at: new Date(draft.updated_at).toISOString(),
  };
}

const asText = (v: DraftView) =>
  v.lines.length === 0 && !v.customer_email
    ? "Your draft order is empty."
    : `Draft order for ${v.customer ?? v.customer_email ?? "(no customer yet)"}:\n` +
      (v.lines.length ? v.lines.map((l) => `${l.product} x${l.quantity} @ ${l.unit_price ?? "?"} = ${l.line_total ?? "?"}`).join("\n") : "(no products yet)") +
      `\nEstimated total: ${v.estimated_total}`;

export function registerDraftTools(server: McpServer, env: Env, who: TenantContext) {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Add products to the user's draft order, or set its customer, without creating an order yet. Use it when the user builds an order " +
        "over several messages (\"start an order for Ayesha\", \"add 10 gel pens\", \"and 2 staplers\"). Adding a product that is already in the draft " +
        "adds to its quantity. The draft is kept between messages and cleared after 24 hours without changes. Call submit_draft when the user says it's ready.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        customer_email: z.string().trim().email().max(200).optional().describe("Set (or change) the draft's customer, an existing customer's email"),
        items: z.array(z.object({
          product: z.string().trim().min(1).max(100).describe("Exact catalog product name"),
          quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`Units to add, 1 to ${MAX_QUANTITY}`),
        })).max(MAX_DRAFT_LINES).default([]).describe("Products to add"),
      }),
      outputSchema: draftShape,
    },
    async ({ customer_email, items }) => {
      if (!customer_email && items.length === 0) return fail("Give a customer_email, some items, or both. Nothing was changed.");
      // Check names against the catalog now, so the user hears about a typo on this message, not at submit.
      let found: { customer: string | null; products: { name: string }[] };
      try {
        found = await forTenant(env, who, async (q) => ({
          customer: customer_email
            ? (await q<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 AND lower(email) = lower($2)`, [who.orgId, customer_email]))[0]?.name ?? null
            : null,
          products: await q<{ name: string }>(`SELECT name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
            [who.orgId, items.map((i) => i.product.toLowerCase())]),
        }));
      } catch (err) {
        logDbError("add_to_draft", err);
        return fail(DB_DOWN);
      }
      if (customer_email && !found.customer) return fail(`No customer with email ${customer_email}. Check the address with the user. Nothing was changed.`);
      const missing = items.filter((i) => !found.products.some((p) => p.name.toLowerCase() === i.product.toLowerCase()));
      if (missing.length) return fail(`No product named ${missing.map((m) => `"${m.product}"`).join(", ")} in the catalog. Check the spelling with the user. Nothing was changed.`);
      // Store the catalog's spelling, so "gel pen blue" and "Gel Pen Blue" are one line.
      const lines = items.map((i) => ({ product: found.products.find((p) => p.name.toLowerCase() === i.product.toLowerCase())!.name, quantity: i.quantity }));
      try {
        const r = await userState(env, who).addToDraft(customer_email ?? null, lines);
        if ("error" in r) return fail(r.error);
        const view = await describe(env, who, r.draft);
        return { content: [{ type: "text", text: asText(view) }], structuredContent: view };
      } catch (err) {
        logDbError("add_to_draft", err);
        return fail(DRAFT_GONE);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View my draft order",
      description: "Show the user's current draft order: customer, products, quantities and the total at today's list prices. Nothing is saved or changed.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: draftShape,
    },
    async () => {
      try {
        const view = await describe(env, who, await userState(env, who).getDraft());
        return { content: [{ type: "text", text: asText(view) }], structuredContent: view };
      } catch (err) {
        logDbError("view_draft", err);
        return fail(DRAFT_GONE);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description: "Throw away the user's draft order. No order is created or deleted. Confirm with the user first.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
    },
    async () => {
      try {
        const cleared = await userState(env, who).clearDraft();
        return { content: [{ type: "text", text: cleared ? "Draft cleared." : "There was no draft to clear." }], structuredContent: { cleared } };
      } catch {
        return fail(DRAFT_GONE);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Turn the user's draft order into a real order, at today's list prices, and clear the draft. Show the user the draft (view_draft) " +
        "and get their go-ahead before calling. If something in the draft is wrong the order is not created and the draft is kept, so it can be fixed.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number(),
      }),
    },
    async () => {
      const state = userState(env, who);
      let draft: Draft | null;
      try {
        draft = await state.getDraft();
      } catch {
        return fail(DRAFT_GONE);
      }
      if (!draft || draft.lines.length === 0) return fail("The draft has no products yet. Add some with add_to_draft first.");
      if (!draft.customer_email) return fail("The draft has no customer yet. Ask the user who it's for, then call add_to_draft with customer_email.");
      let result: Awaited<ReturnType<typeof createOrder>>;
      try {
        result = await createOrder(env, who, { customer_email: draft.customer_email, items: draft.lines });
      } catch (err) {
        logDbError("submit_draft", err);
        return fail("Could not save the order, and nothing was saved. The draft is kept. Wait a few seconds and call submit_draft again.");
      }
      if ("error" in result) return fail(`${result.error} The draft is kept, so it can be fixed with add_to_draft or clear_draft.`);
      await emitOrderCreated(env, who, result); // step 15
      // Only now, with the order saved, is the draft cleared. If this fails the order still stands: say so.
      const cleared = await state.clearDraftIf(draft.version).catch(() => false);
      const text = `Created ${result.order_id} on ${result.order_date} for ${result.customer}:\n` +
        result.lines.map((l) => `${l.product} x${l.quantity} @ ${l.unit_price} = ${l.line_total}`).join("\n") +
        `\nTotal: ${result.total}\n` +
        (cleared ? "The draft is now empty." : "The draft changed while the order was saved, so it was kept. Check it with view_draft before submitting again.");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
