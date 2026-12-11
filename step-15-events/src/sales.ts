import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError, type Query, type Row } from "./db";

import type { TenantContext } from "./tenant";
import { registerCompanyTools } from "./company";
import { registerPolicyTools } from "./policy";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { registerWidgets, UI } from "./widgets";
import { registerSkills } from "./skills";
import { limitWriteTools } from "./user-state";
import { registerDraftTools } from "./drafts";
import { registerImportTools } from "./imports";
import { registerReportTools } from "./reports";
import { registerTaskSupport } from "./tasks";
import { emitOrderCreated, registerEvents } from "./events";

// Who is calling: the tenant context resolved once per request (tenant.ts), never from tool arguments.
export type Identity = TenantContext;


// A recoverable error: the model reads the text and knows what to do next.
export function fail(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export const DB_DOWN = "Could not reach the sales database. Wait a few seconds and call the tool again.";

// What each table is for, so describe_schema can explain the design and not just list columns.
const TABLE_PURPOSE: Record<string, string> = {
  customers: "One row per customer of the company: name, email and city, stored once.",
  categories: "One row per product category.",
  products: "The catalog: one row per product, its category and today's list price.",
  orders: "One row per order: who ordered and when.",
  order_items: "One row per product in an order: quantity and the price actually paid (a copy kept on purpose).",
};

// ---- The ten business questions. Each is fixed SQL we wrote and reviewed; the model only picks a name. ----
// $1 is always the caller's company, $2/$3 the date range, $4 (when used) the row limit.
const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";
const LINES = `FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
const IN_RANGE = `o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;

const QUESTIONS = {
  monthly_revenue: {
    about: "Revenue and number of orders per calendar month.",
    limited: false,
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          ${LINES} WHERE ${IN_RANGE} GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    about: "Products that brought in the most revenue, with units sold.",
    limited: true,
    sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          ${LINES}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_RANGE} GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  },
  best_customers: {
    about: "Customers who spent the most, with their city and number of orders.",
    limited: true,
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          ${LINES} JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE} GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    about: "Revenue and units sold per product category.",
    limited: false,
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          ${LINES}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_RANGE} GROUP BY c.name ORDER BY revenue DESC`,
  },
  revenue_by_city: {
    about: "Revenue per customer city.",
    limited: false,
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers, ${REVENUE} AS revenue
          ${LINES} JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE} GROUP BY cu.city ORDER BY revenue DESC`,
  },
  average_order_value: {
    about: "Number of orders, total revenue and the average value of one order.",
    limited: false,
    sql: `SELECT count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue,
                 round(sum(i.quantity * i.unit_price) / nullif(count(DISTINCT o.order_id), 0), 2)::float8 AS average_order_value
          ${LINES} WHERE ${IN_RANGE}`,
  },
  orders_per_customer: {
    about: "How many orders each customer placed, with their first and last order date (customers with none included).",
    limited: true,
    sql: `SELECT cu.name AS customer, count(o.order_id)::int AS orders,
                 to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
          FROM customers cu
          LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
                            AND o.order_date BETWEEN $2::date AND $3::date
          WHERE cu.org_id = $1 GROUP BY cu.name ORDER BY orders DESC, customer LIMIT $4`,
  },
  products_never_sold: {
    about: "Catalog products with no sales in the period.",
    limited: false,
    sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
          FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1 AND NOT EXISTS (
            SELECT 1 ${LINES} WHERE ${IN_RANGE} AND i.product_id = p.product_id)
          ORDER BY p.name`,
  },
  sale_price_vs_list_price: {
    about: "Each product's list price next to the prices it actually sold at (sale prices are kept per order line on purpose).",
    limited: false,
    sql: `SELECT p.name AS product, p.list_price::float8 AS list_price,
                 min(i.unit_price)::float8 AS lowest_sale_price, max(i.unit_price)::float8 AS highest_sale_price,
                 sum(i.quantity) FILTER (WHERE i.unit_price < p.list_price)::int AS units_sold_below_list_price
          ${LINES} JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE ${IN_RANGE} GROUP BY p.name, p.list_price ORDER BY p.name`,
  },
  largest_orders: {
    about: "The biggest single orders by value.",
    limited: true,
    sql: `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
                 count(*)::int AS products, ${REVENUE} AS total
          ${LINES} JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE} GROUP BY o.order_id, o.order_date, cu.name ORDER BY total DESC, o.order_id LIMIT $4`,
  },
} as const;

type QuestionName = keyof typeof QUESTIONS;
const questionNames = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), "Not a real date");

// ---- The comparisons: the same question asked of the flat spreadsheet and of the normalized tables. ----
const ONE_VALUE = String.raw`^\s*\d+\s*$`; // a quantity cell holding a single number (rows breaking 1NF don't)

async function compare(query: Query, org: string, question: "revenue_by_city" | "customer_cities" | "product_prices") {
  if (question === "revenue_by_city") {
    const flat = await query<Row>(
      `SELECT customer_city AS city, round(sum(quantity::int * unit_price::numeric), 2)::float8 AS revenue
       FROM staging.flat_sales WHERE org_id = $1 AND quantity ~ $2 GROUP BY 1 ORDER BY revenue DESC`, [org, ONE_VALUE]);
    const [skipped] = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND quantity !~ $2`, [org, ONE_VALUE]);
    const normalized = await query<Row>(
      `SELECT cu.city, ${REVENUE} AS revenue ${LINES}
       JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 GROUP BY cu.city ORDER BY revenue DESC`, [org]);
    const total = (rows: Row[]) => Math.round(rows.reduce((s, r) => s + Number(r.revenue), 0) * 100) / 100;
    const anomalies = [
      `The flat sheet totals ${total(flat)}, the normalized tables ${total(normalized)}.`,
      `${skipped.n} flat row(s) hold several products in one cell, so SUM can't read them and their sales are missing (breaks 1NF).`,
      "In the flat sheet a customer's revenue follows whatever city each row says, so a customer with two cities is split across both (an update anomaly). In the normalized design each customer has one city.",
    ];
    return { flat, normalized, anomalies };
  }

  if (question === "customer_cities") {
    const flat = await query<Row>(
      `SELECT customer_name AS customer, customer_email AS email, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
       FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1, 2 HAVING count(DISTINCT customer_city) > 1 ORDER BY 1`, [org]);
    const normalized = await query<Row>(
      `SELECT name AS customer, email, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY name`,
      [org, flat.map((r) => r.email)]);
    const anomalies = flat.map((r) =>
      `${r.customer} has ${(r.cities as string[]).length} cities in the flat sheet (${(r.cities as string[]).join(", ")}) because the city is repeated on every order row and only some rows were updated. In customers the city is stored once: ${normalized.find((n) => n.email === r.email)?.city ?? "?"}.`);
    if (anomalies.length === 0) anomalies.push("No customer has more than one city in the flat sheet.");
    return { flat, normalized, anomalies };
  }

  const flat = await query<Row>(
    `SELECT product_name AS product, array_agg(DISTINCT unit_price::numeric::float8 ORDER BY unit_price::numeric::float8) AS prices_seen
     FROM staging.flat_sales WHERE org_id = $1 AND quantity ~ $2 GROUP BY 1 ORDER BY 1`, [org, ONE_VALUE]);
  const normalized = await query<Row>(
    `SELECT p.name AS product, p.list_price::float8 AS list_price,
            array_agg(DISTINCT i.unit_price::float8 ORDER BY i.unit_price::float8) FILTER (WHERE i.unit_price IS NOT NULL) AS sale_prices
     FROM products p LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
     WHERE p.org_id = $1 GROUP BY p.name, p.list_price ORDER BY 1`, [org]);
  const anomalies = [
    "In the flat sheet a product's price is just whatever each row says, so there is no single answer to \"what does it cost?\".",
    "In the normalized design list_price on products is the one current price, and unit_price on order_items is a copy kept on purpose: the price that customer actually paid, which must not change when the catalog does.",
    `Products in the catalog but in no flat row (the insert anomaly the flat sheet can't hold): ${
      normalized.filter((n) => !flat.some((f) => f.product === n.product)).map((n) => n.product).join(", ") || "none"}.`,
  ];
  return { flat, normalized, anomalies };
}


// ---- create_order's core (step 11): used by create_order, submit_draft and, later, background imports. ----
export type OrderLine = { product: string; quantity: number; unit_price: number; line_total: number };
export type CreatedOrder = { order_id: string; order_date: string; customer: string; lines: OrderLine[]; total: number };
export type OrderInput = { customer_email: string; items: { product: string; quantity: number }[]; order_date?: string };

// Saves one order for `who`'s company, all or nothing. Returns { error } for anything the user can fix
// (unknown customer or product, a repeated product); throws only when the database can't be reached.
export async function createOrder(env: Env, who: Identity, input: OrderInput): Promise<{ error: string } | CreatedOrder> {
  return forTenant(env, who, (query) => createOrderIn(query, who, input));
}

// The same, inside a transaction the caller already opened with forTenant (step 12: the import consumer
// saves an order and its import_rows record in ONE transaction, so a retried message can't save it twice).
export async function createOrderIn(query: Query, who: Pick<Identity, "orgId">, input: OrderInput): Promise<{ error: string } | CreatedOrder> {
  const { customer_email, items, order_date = new Date().toISOString().slice(0, 10) } = input;
  const names = items.map((i) => i.product.toLowerCase());
  const repeated = names.filter((n, k) => names.indexOf(n) !== k);
  if (repeated.length > 0) {
    return { error: `Each product may appear once. Merge the lines for ${[...new Set(repeated)].join(", ")} into one line with the total quantity, then try again.` };
  }
  type Line = OrderLine;
  // "Not found" reads the same whether the customer doesn't exist or belongs to another company:
  // row-level security hides the other company's rows, so this tool can't even tell the difference.
  const [customer] = await query<{ customer_id: number; name: string }>(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(email) = lower($2)`,
    [who.orgId, customer_email]);
  if (!customer) {
    return { error: `No customer with email ${customer_email}. Check the address with the user. This tool can't create customers.` };
  }
  const products = await query<{ product_id: number; name: string }>(
    `SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [who.orgId, names]);
  const missing = items.filter((i) => !products.some((p) => p.name.toLowerCase() === i.product.toLowerCase()));
  if (missing.length > 0) {
    return { error: `No product named ${missing.map((m) => `"${m.product}"`).join(", ")} in the catalog. Check the spelling with the user (get_sales_summary with group_by "product" lists products that have sold). Nothing was saved.` };
  }
  // One order number at a time per company, so two orders created at once can't get the same id.
  await query(`SELECT pg_advisory_xact_lock(hashtext('orders:' || $1))`, [who.orgId]);
  const [{ order_id }] = await query<{ order_id: string }>(
    `SELECT 'SO-' || (coalesce(max(substring(order_id FROM '^SO-(\\d+)$')::int), 999) + 1) AS order_id
     FROM orders WHERE org_id = $1`, [who.orgId]);
  await query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4::date)`,
    [who.orgId, order_id, customer.customer_id, order_date]);
  // unit_price is a copy of today's list price, kept on purpose (step 5): a later price change must
  // not change what this customer paid.
  const lines = await query<Line>(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, x.quantity, p.list_price
     FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
     JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
     RETURNING (SELECT name FROM products WHERE org_id = $1 AND product_id = order_items.product_id) AS product,
               quantity, unit_price::float8 AS unit_price, round(quantity * unit_price, 2)::float8 AS line_total`,
    [who.orgId, order_id,
      items.map((i) => products.find((p) => p.name.toLowerCase() === i.product.toLowerCase())!.product_id),
      items.map((i) => i.quantity)]);
  const total = Math.round(lines.reduce((s, l) => s + l.line_total, 0) * 100) / 100;
  return { order_id, order_date, customer: customer.name, lines, total };
}

export function buildServer(env: Env, who: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-15", version: "1.0.0" });
  // Step 11: from here on, every tool marked readOnlyHint: false checks the caller's rate limit first.
  limitWriteTools(server, env, who);

  // Tool 1: describe_schema
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Explain how the sales database is designed: each table, what it is for, its columns, its primary key and the foreign keys that link it to other tables. Use this when the user asks how the data is organized or what can be asked. It returns structure only, no data; use answer_business_question for numbers.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(z.object({
          name: z.string(),
          purpose: z.string(),
          columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
          keys: z.array(z.string()),
        })),
      }),
    },
    async () => {
      type Col = { table: string; name: string; type: string; nullable: boolean };
      type Key = { table: string; def: string };
      let cols: Col[];
      let keys: Key[];
      try {
        // Structure only, no business rows, but it still goes through forTenant: no query runs outside it.
        ({ cols, keys } = await forTenant(env, who, async (query) => ({
          cols: await query<Col>(
            `SELECT table_name AS table, column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable
             FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position`,
            [Object.keys(TABLE_PURPOSE)]),
          keys: await query<Key>(
            `SELECT c.conrelid::regclass::text AS table, pg_get_constraintdef(c.oid) AS def
             FROM pg_constraint c
             WHERE c.connamespace = 'public'::regnamespace AND c.contype IN ('p', 'f', 'u')
               AND c.conrelid::regclass::text = ANY($1::text[])
             ORDER BY 1, c.contype DESC, 2`,
            [Object.keys(TABLE_PURPOSE)]),
        })));
      } catch (err) {
        logDbError("describe_schema", err);
        return fail(DB_DOWN);
      }
      const tables = Object.entries(TABLE_PURPOSE).map(([name, purpose]) => ({
        name,
        purpose,
        columns: cols.filter((c) => c.table === name).map(({ name, type, nullable }) => ({ name, type, nullable })),
        keys: keys.filter((k) => k.table === name).map((k) => k.def),
      }));
      const text = tables
        .map((t) => `${t.name}: ${t.purpose}\n  columns: ${t.columns.map((c) => c.name).join(", ")}\n  ${t.keys.join("\n  ")}`)
        .join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );

  // Tool 2: answer_business_question
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten fixed sales questions from the company's database, optionally for a date range. Pick the question that matches what the user asked: " +
        questionNames.map((q) => `${q} (${QUESTIONS[q].about})`).join("; ") +
        ". For \"last month\" or \"this year\", pass from and to. Data covers December 2025 to November 2026. If none of the questions fits, tell the user which ones are available instead of guessing.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        question: z.enum(questionNames).describe("Which question to answer"),
        from: isoDate.optional().describe("First day to include, YYYY-MM-DD. Leave out for all data."),
        to: isoDate.optional().describe("Last day to include, YYYY-MM-DD. Leave out for all data."),
        limit: z.number().int().min(1).max(50).default(10).describe("Most rows to return for ranked questions (top_products, best_customers, orders_per_customer, largest_orders)"),
      }),
      outputSchema: z.object({
        question: z.string(),
        from: z.string(),
        to: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ question, from = "1900-01-01", to = "2999-12-31", limit }) => {
      if (from > to) return fail(`from (${from}) is after to (${to}). Swap them and call answer_business_question again.`);
      const q = QUESTIONS[question];
      let rows: Row[];
      try {
        rows = await forTenant(env, who, (query) =>
          query<Row>(q.sql, q.limited ? [who.orgId, from, to, limit] : [who.orgId, from, to]));
      } catch (err) {
        logDbError("answer_business_question", err);
        return fail(DB_DOWN);
      }
      const text = rows.length === 0
        ? `No data for ${question} between ${from} and ${to}.`
        : `${q.about}\n${JSON.stringify(rows)}`;
      return { content: [{ type: "text", text }], structuredContent: { question, from, to, rows } };
    },
  );

  // Tool 3: compare_designs
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the normalized design",
      description:
        "Run the same question against the old flat spreadsheet (staging.flat_sales) and the normalized tables, and list the differences and the anomalies the flat design causes. Use it when the user asks why the database was normalized, why two answers differ, or why a customer had two cities. Questions: revenue_by_city, customer_cities (customers the sheet gives more than one city), product_prices (one price or many).",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        question: z.enum(["revenue_by_city", "customer_cities", "product_prices"]).describe("Which comparison to run"),
      }),
      outputSchema: z.object({
        question: z.string(),
        flat: z.array(z.record(z.string(), z.unknown())),
        normalized: z.array(z.record(z.string(), z.unknown())),
        anomalies: z.array(z.string()),
      }),
    },
    async ({ question }) => {
      try {
        const result = await forTenant(env, who, (query) => compare(query, who.orgId, question));
        const text =
          `Anomalies:\n- ${result.anomalies.join("\n- ")}\n\nFlat sheet: ${JSON.stringify(result.flat)}\nNormalized: ${JSON.stringify(result.normalized)}`;
        return { content: [{ type: "text", text }], structuredContent: { question, ...result } };
      } catch (err) {
        logDbError("compare_designs", err);
        return fail(DB_DOWN);
      }
    },
  );

  // Tool 4: list_orders. One page at a time, so thousands of orders never flood the model's context.
  registerAppTool(server,
    "list_orders",
    {
      title: "List orders",
      _meta: { ui: { resourceUri: UI.ordersTable } }, // step 9: shown as the OrdersTable widget
      description:
        "Show the company's orders as an interactive table (the user can page with Show more), newest first, with optional filters. " +
        "Use it when the user wants to SEE or browse individual orders (\"show me last week's orders\", \"orders from Ayesha\"). Each row is one order: id, date, customer, number of products and total. " +
        "The result also gives how many orders match and their total revenue, so you rarely need every page. If next_cursor is not null and the user wants more, call again with the same filters and that cursor. " +
        "For totals by month, product or customer use get_sales_summary instead.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        from: isoDate.optional().describe("First order date to include, YYYY-MM-DD"),
        to: isoDate.optional().describe("Last order date to include, YYYY-MM-DD"),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name or email"),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product name: only orders containing it"),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page"),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(z.object({
          order_id: z.string(), order_date: z.string(), customer: z.string(), products: z.number(), total: z.number(),
        })),
        matching_orders: z.number(),
        matching_revenue: z.number(),
        next_cursor: z.string().nullable(),
      }),
    },
    async ({ from = "1900-01-01", to = "2999-12-31", customer, product, limit, cursor }) => {
      if (from > to) return fail(`from (${from}) is after to (${to}). Swap them and call list_orders again.`);
      // Keyset pagination: the cursor is the (date, id) of the last order on the page, and the next page starts
      // after it. Unlike OFFSET, a new order arriving between pages can't shift or repeat rows.
      let after: [string, string] | [null, null] = [null, null];
      if (cursor) {
        try {
          const [d, id] = JSON.parse(atob(cursor));
          if (!isoDate.safeParse(d).success || typeof id !== "string") throw new Error();
          after = [d, id];
        } catch {
          return fail("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
        }
      }
      // $1 company, $2/$3 dates, $4 customer filter, $5 product filter.
      const MATCHING = `
        SELECT o.org_id, o.order_id, o.order_date, cu.name AS customer
        FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        WHERE ${IN_RANGE}
          AND ($4::text IS NULL OR cu.name ILIKE '%' || $4 || '%' OR cu.email ILIKE '%' || $4 || '%')
          AND ($5::text IS NULL OR EXISTS (
            SELECT 1 FROM order_items pi JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
            WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE '%' || $5 || '%'))`;
      const filters = [who.orgId, from, to, customer ?? null, product ?? null];
      let page: { order_id: string; order_date: string; customer: string; products: number; total: number }[];
      let totals: { matching_orders: number; matching_revenue: number };
      try {
        ({ page, totals } = await forTenant(env, who, async (query) => ({
          page: await query(
            `WITH m AS (${MATCHING})
             SELECT m.order_id, to_char(m.order_date, 'YYYY-MM-DD') AS order_date, m.customer,
                    count(*)::int AS products, round(sum(i.quantity * i.unit_price), 2)::float8 AS total
             FROM m JOIN order_items i ON i.org_id = m.org_id AND i.order_id = m.order_id
             WHERE i.org_id = $1 AND ($6::date IS NULL OR (m.order_date, m.order_id) < ($6::date, $7::text))
             GROUP BY m.order_id, m.order_date, m.customer
             ORDER BY m.order_date DESC, m.order_id DESC LIMIT $8`,
            [...filters, ...after, limit + 1]), // one extra row tells us whether there is a next page
          totals: (await query<{ matching_orders: number; matching_revenue: number }>(
            `WITH m AS (${MATCHING})
             SELECT count(DISTINCT m.order_id)::int AS matching_orders,
                    coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS matching_revenue
             FROM m JOIN order_items i ON i.org_id = m.org_id AND i.order_id = m.order_id WHERE i.org_id = $1`,
            filters))[0],
        })));
      } catch (err) {
        logDbError("list_orders", err);
        return fail(DB_DOWN);
      }
      const hasMore = page.length > limit;
      const orders = page.slice(0, limit);
      const last = orders.at(-1);
      const next_cursor = hasMore && last ? btoa(JSON.stringify([last.order_date, last.order_id])) : null;
      const text = orders.length === 0
        ? "No orders match those filters."
        : `${totals.matching_orders} matching order(s), revenue ${totals.matching_revenue}. Showing ${orders.length}` +
          `${next_cursor ? ", more available (pass next_cursor)" : ", that's all"}:\n` +
          orders.map((o) => `${o.order_id} ${o.order_date} ${o.customer}: ${o.products} product(s), ${o.total}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { orders, ...totals, next_cursor } };
    },
  );

  // Tool 5: get_sales_summary. Totals instead of rows: a year of sales in a dozen lines.
  const GROUPS = {
    month: { key: "to_char(o.order_date, 'YYYY-MM')", joins: "", order: "key" },
    product: {
      key: "p.name",
      joins: "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id",
      order: "revenue DESC, key",
    },
    customer: {
      key: "cu.name",
      joins: "JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id",
      order: "revenue DESC, key",
    },
  } as const;
  registerAppTool(server,
    "get_sales_summary",
    {
      title: "Sales summary",
      _meta: { ui: { resourceUri: UI.salesChart } }, // step 9: shown as the SalesChart widget
      description:
        "Show total orders, units and revenue as a bar chart, grouped by month, product or customer, for an optional date range, plus the grand total. " +
        "Use it for trends, rankings and \"chart\"/\"graph\" requests. " +
        "Use it for questions like \"sales per month\", \"which products sell best\" or \"who are our biggest customers\". Products and customers are ranked by revenue; months are in date order.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]).describe("What to total by"),
        from: isoDate.optional().describe("First day to include, YYYY-MM-DD"),
        to: isoDate.optional().describe("Last day to include, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(50).default(12).describe("Most groups to return"),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        groups: z.array(z.object({ key: z.string(), orders: z.number(), units: z.number(), revenue: z.number() })),
        groups_total: z.number(),
        total: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
      }),
    },
    async ({ group_by, from = "1900-01-01", to = "2999-12-31", limit }) => {
      if (from > to) return fail(`from (${from}) is after to (${to}). Swap them and call get_sales_summary again.`);
      const g = GROUPS[group_by];
      type Group = { key: string; orders: number; units: number; revenue: number; groups_total: number };
      let rows: Group[];
      let total: { orders: number; units: number; revenue: number };
      try {
        ({ rows, total } = await forTenant(env, who, async (query) => ({
          rows: await query<Group>(
            `SELECT ${g.key} AS key, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
                    ${REVENUE} AS revenue, (count(*) OVER ())::int AS groups_total
             ${LINES} ${g.joins} WHERE ${IN_RANGE} GROUP BY 1 ORDER BY ${g.order} LIMIT $4`,
            [who.orgId, from, to, limit]),
          total: (await query<{ orders: number; units: number; revenue: number }>(
            `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
                    coalesce(${REVENUE}, 0) AS revenue ${LINES} WHERE ${IN_RANGE}`,
            [who.orgId, from, to]))[0],
        })));
      } catch (err) {
        logDbError("get_sales_summary", err);
        return fail(DB_DOWN);
      }
      const groups = rows.map(({ groups_total: _, ...r }) => r);
      const groups_total = rows[0]?.groups_total ?? 0;
      const text = groups.length === 0
        ? `No sales between ${from} and ${to}.`
        : `By ${group_by}${groups_total > groups.length ? ` (top ${groups.length} of ${groups_total})` : ""}:\n` +
          groups.map((r) => `${r.key}: ${r.orders} order(s), ${r.units} unit(s), revenue ${r.revenue}`).join("\n") +
          `\nTotal: ${total.orders} order(s), ${total.units} unit(s), revenue ${total.revenue}`;
      return { content: [{ type: "text", text }], structuredContent: { group_by, groups, groups_total, total } };
    },
  );

  // Tool 6: create_order. The one write tool: validated, all-or-nothing, and only for the caller's company.
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the company, with one or more catalog products and quantities. " +
        "Each line is charged the product's current list price. The order and all its lines are saved together or not at all. " +
        "Confirm the customer and products with the user before calling. It can't create new customers or products.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        customer_email: z.string().trim().email().max(200).describe("The existing customer's email address"),
        items: z.array(z.object({
          product: z.string().trim().min(1).max(100).describe("Exact catalog product name, e.g. \"Gel Pen Blue\""),
          quantity: z.number().int().min(1).max(1000).describe("Units, 1 to 1000"),
        })).min(1).max(20).describe("The products in the order, each product at most once"),
        order_date: isoDate.optional().describe("Order date, YYYY-MM-DD. Leave out for today."),
      }),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number(),
      }),
    },
    async ({ customer_email, items, order_date }) => {
      // Step 11: the same core as submit_draft, so a draft and a direct order are saved by one piece of code.
      let result: Awaited<ReturnType<typeof createOrder>>;
      try {
        result = await createOrder(env, who, { customer_email, items, order_date });
      } catch (err) {
        logDbError("create_order", err);
        return fail("Could not save the order, and nothing was saved. Wait a few seconds and call create_order again.");
      }
      if ("error" in result) return fail(result.error);
      await emitOrderCreated(env, who, result); // step 15: queued, so it never slows the order down
      const text = `Created ${result.order_id} on ${result.order_date} for ${result.customer}:\n` +
        result.lines.map((l) => `${l.product} x${l.quantity} @ ${l.unit_price} = ${l.line_total}`).join("\n") +
        `\nTotal: ${result.total}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  // Tool 6a: open_order_form (step 9). Read-only: it only gives the form its choices. The widget then calls
  // create_order itself, through the host, when the user presses Create order.
  registerAppTool(server,
    "open_order_form",
    {
      title: "Open the order form",
      _meta: { ui: { resourceUri: UI.orderForm } },
      description:
        "Open an interactive form where the user picks a customer, products and quantities and creates the order themselves. " +
        "Use it when the user wants to enter or place an order but hasn't given every detail (\"I want to place an order\", \"new order for Ayesha\"). " +
        "If they already gave the exact customer email, products and quantities, call create_order directly instead.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        customer_email: z.string().trim().email().max(200).optional().describe("Preselect this customer, if the user named one"),
      }),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string() })),
        products: z.array(z.object({ name: z.string(), list_price: z.number() })),
      }),
    },
    async () => {
      type Choices = { customers: { name: string; email: string }[]; products: { name: string; list_price: number }[] };
      let choices: Choices;
      try {
        choices = await forTenant(env, who, async (query) => ({
          customers: await query<{ name: string; email: string }>(
            `SELECT name, email FROM customers WHERE org_id = $1 ORDER BY name LIMIT 200`, [who.orgId]),
          products: await query<{ name: string; list_price: number }>(
            `SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 200`, [who.orgId]),
        }));
      } catch (err) {
        logDbError("open_order_form", err);
        return fail(DB_DOWN);
      }
      const text = `Order form opened with ${choices.customers.length} customer(s) and ${choices.products.length} product(s). ` +
        "The user fills it in and creates the order in the form; don't call create_order for it yourself.";
      return { content: [{ type: "text", text }], structuredContent: choices };
    },
  );

  // Tool 6b: get_order (step 7). Takes an order id, the classic thing an attacker guesses. The company still
  // comes from the token: a guessed id from another company is "not found", exactly like an id that doesn't exist.
  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description: "Show one order of the signed-in user's company by its order id (e.g. SO-1001): date, customer and lines with prices.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({ order_id: z.string().trim().min(1).max(40).describe("The order id, e.g. SO-1001") }),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number(),
      }),
    },
    async ({ order_id }) => {
      type Line = { product: string; quantity: number; unit_price: number; line_total: number };
      let head: { order_date: string; customer: string } | undefined;
      let lines: Line[] = [];
      try {
        ({ head, lines } = await forTenant(env, who, async (query) => ({
          head: (await query<{ order_date: string; customer: string }>(
            `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer
               FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
              WHERE o.org_id = $1 AND o.order_id = $2`, [who.orgId, order_id]))[0],
          lines: await query<Line>(
            `SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price, round(i.quantity * i.unit_price, 2)::float8 AS line_total
               FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
              WHERE i.org_id = $1 AND i.order_id = $2 ORDER BY p.name`, [who.orgId, order_id]),
        })));
      } catch (err) {
        logDbError("get_order", err);
        return fail(DB_DOWN);
      }
      if (!head) return fail(`No order ${order_id} in your company. Check the id with list_orders.`);
      const total = Math.round(lines.reduce((s, l) => s + l.line_total, 0) * 100) / 100;
      const result = { order_id, ...head, lines, total };
      const text = `${order_id} on ${head.order_date} for ${head.customer}:\n` +
        lines.map((l) => `${l.product} x${l.quantity} @ ${l.unit_price} = ${l.line_total}`).join("\n") + `\nTotal: ${total}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  // Tool 7: list_company_members (admin only), kept from step 4. Members live in D1 with the sign-in data.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their role (admin or member). Only company admins may use this; members get a permission error.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
    },
    async () => {
      // The role was looked up in D1 for this very request, so a demoted admin loses access at once.
      if (who.role !== "admin") {
        return fail("403 Forbidden: only company admins can list members. Your role is \"" + who.role + "\". Ask an admin of your company.");
      }
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role
           FROM member m JOIN "user" u ON u.id = m.userId
          WHERE m.organizationId = ? ORDER BY m.createdAt`,
      )
        .bind(who.orgId)
        .all<{ name: string; email: string; role: string }>();
      const text = results.map((m) => `- ${m.name} <${m.email}>: ${m.role}`).join("\n");
      return { content: [{ type: "text", text: `${results.length} member(s):\n${text}` }], structuredContent: { members: results } };
    },
  );

  registerCompanyTools(server, env, who); // step 7: company settings, members, invitations
  registerPolicyTools(server, env, who); // step 8: search by meaning
  registerWidgets(server); // step 9: the ui:// resources the three widget tools point at
  registerSkills(server, env, who); // step 10: a shared skill + this company's own playbook skill
  registerDraftTools(server, env, who); // step 11: a draft order kept in the user's UserState Durable Object
  registerImportTools(server, env, who); // step 12: bulk CSV import through the order-imports queue
  registerReportTools(server, env, who); // step 13: the generate-sales-report Workflow, with approval
  registerTaskSupport(server, env, who); // step 14: the same Workflow as an MCP task (tasks/get, update, cancel)
  registerEvents(server, env, who); // step 15: order.created and sales.threshold_reached (events/list, events/poll, list_recent_events)

  return server;
}
