import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { query } from "./db";

// Who is calling. Built only from the verified access token plus a fresh membership lookup, never from tool arguments.
export type Identity = { userId: string; orgId: string; role: string };

type Row = Record<string, unknown>;

// A recoverable error: the model reads the text and knows what to do next.
function fail(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const DB_DOWN = "Could not reach the sales database. Wait a few seconds and call the tool again.";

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

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

// ---- The comparisons: the same question asked of the flat spreadsheet and of the normalized tables. ----
const ONE_VALUE = String.raw`^\s*\d+\s*$`; // a quantity cell holding a single number (rows breaking 1NF don't)

async function compare(env: Env, org: string, question: "revenue_by_city" | "customer_cities" | "product_prices") {
  if (question === "revenue_by_city") {
    const flat = await query<Row>(env,
      `SELECT customer_city AS city, round(sum(quantity::int * unit_price::numeric), 2)::float8 AS revenue
       FROM staging.flat_sales WHERE org_id = $1 AND quantity ~ $2 GROUP BY 1 ORDER BY revenue DESC`, [org, ONE_VALUE]);
    const [skipped] = await query<{ n: number }>(env,
      `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND quantity !~ $2`, [org, ONE_VALUE]);
    const normalized = await query<Row>(env,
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
    const flat = await query<Row>(env,
      `SELECT customer_name AS customer, customer_email AS email, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
       FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1, 2 HAVING count(DISTINCT customer_city) > 1 ORDER BY 1`, [org]);
    const normalized = await query<Row>(env,
      `SELECT name AS customer, email, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY name`,
      [org, flat.map((r) => r.email)]);
    const anomalies = flat.map((r) =>
      `${r.customer} has ${(r.cities as string[]).length} cities in the flat sheet (${(r.cities as string[]).join(", ")}) because the city is repeated on every order row and only some rows were updated. In customers the city is stored once: ${normalized.find((n) => n.email === r.email)?.city ?? "?"}.`);
    if (anomalies.length === 0) anomalies.push("No customer has more than one city in the flat sheet.");
    return { flat, normalized, anomalies };
  }

  const flat = await query<Row>(env,
    `SELECT product_name AS product, array_agg(DISTINCT unit_price::numeric::float8 ORDER BY unit_price::numeric::float8) AS prices_seen
     FROM staging.flat_sales WHERE org_id = $1 AND quantity ~ $2 GROUP BY 1 ORDER BY 1`, [org, ONE_VALUE]);
  const normalized = await query<Row>(env,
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

export function buildServer(env: Env, who: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
      let cols: { table: string; name: string; type: string; nullable: boolean }[];
      let keys: { table: string; def: string }[];
      try {
        cols = await query(env,
          `SELECT table_name AS table, column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position`,
          [Object.keys(TABLE_PURPOSE)]);
        keys = await query(env,
          `SELECT c.conrelid::regclass::text AS table, pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
           WHERE c.connamespace = 'public'::regnamespace AND c.contype IN ('p', 'f', 'u')
             AND c.conrelid::regclass::text = ANY($1::text[])
           ORDER BY 1, c.contype DESC, 2`,
          [Object.keys(TABLE_PURPOSE)]);
      } catch (err) {
        console.error("describe_schema failed:", err);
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
        rows = await query<Row>(env, q.sql, q.limited ? [who.orgId, from, to, limit] : [who.orgId, from, to]);
      } catch (err) {
        console.error("answer_business_question failed:", err);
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
        const result = await compare(env, who.orgId, question);
        const text =
          `Anomalies:\n- ${result.anomalies.join("\n- ")}\n\nFlat sheet: ${JSON.stringify(result.flat)}\nNormalized: ${JSON.stringify(result.normalized)}`;
        return { content: [{ type: "text", text }], structuredContent: { question, ...result } };
      } catch (err) {
        console.error("compare_designs failed:", err);
        return fail(DB_DOWN);
      }
    },
  );

  // Tool 4: list_company_members (admin only), kept from step 4. Members live in D1 with the sign-in data.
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

  return server;
}
