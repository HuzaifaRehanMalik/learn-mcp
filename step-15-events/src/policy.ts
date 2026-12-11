import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError } from "./db";
import { embed, thresholdFor } from "./embed";
import { splitIntoPassages, toVector } from "./retrieval";
import { DB_DOWN, fail } from "./sales";
import type { TenantContext } from "./tenant";

// Step 8: search by meaning over the company's own sales policies and product descriptions.
// Every search runs inside forTenant (the company from the token, RLS forced), never with a company from input.

const MAX_DOC_CHARS = 20_000;
const MAX_PASSAGES = 60;
const round = (x: number) => Math.round(x * 1000) / 1000;

const passageShape = z.object({ document: z.string(), title: z.string(), line: z.number(), text: z.string(), similarity: z.number() });

export function registerPolicyTools(server: McpServer, env: Env, who: TenantContext) {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description:
        "Find the rules in the signed-in company's own sales policies (discounts, returns, credit terms, and any added by an admin) that answer a question, " +
        "in the user's own words. Returns up to 3 passages, each with its document and line. Answer ONLY from the passages and cite each one you use " +
        "as (document, line N). If abstained is true, tell the user the policies don't cover it; don't guess.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({ question: z.string().trim().min(3).max(500).describe("The question, in the user's words") }),
      outputSchema: z.object({ abstained: z.boolean(), passages: z.array(passageShape), message: z.string() }),
    },
    async ({ question }) => {
      let passages: z.infer<typeof passageShape>[];
      try {
        const [q] = await embed(env, [question]);
        passages = await forTenant(env, who, (query) => query<z.infer<typeof passageShape>>(
          `SELECT p.document_id AS document, d.title, p.line, p.content AS text, (1 - (p.embedding <=> $2::vector))::float8 AS similarity
             FROM policy_passages p JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
            WHERE p.org_id = $1
            ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
            LIMIT 3`, [who.orgId, toVector(q)]));
      } catch (err) {
        logDbError("search_sales_policy", err);
        return fail(DB_DOWN);
      }
      const threshold = thresholdFor(env);
      const close = passages.filter((p) => p.similarity >= threshold).map((p) => ({ ...p, similarity: round(p.similarity) }));
      if (close.length === 0) {
        const message = "abstained: The company's sales policies don't cover this. Tell the user so, and don't answer from general knowledge.";
        return { content: [{ type: "text", text: message }], structuredContent: { abstained: true, passages: [], message } };
      }
      const message = "Answer only from these passages and cite each one you use as (document, line N).";
      const text = close.map((p) => `[${p.document}, line ${p.line}] (similarity ${p.similarity}) ${p.text}`).join("\n") + `\n${message}`;
      return { content: [{ type: "text", text }], structuredContent: { abstained: false, passages: close, message } };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find catalog products of the signed-in company whose description matches what the user needs, in their own words " +
        "(e.g. \"something to keep papers together\"). Returns up to `limit` products with price and similarity. Mention only products returned here.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        need: z.string().trim().min(3).max(300).describe("What the user is looking for"),
        limit: z.number().int().min(1).max(10).default(3),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        products: z.array(z.object({ product: z.string(), description: z.string(), list_price: z.number(), similarity: z.number() })),
      }),
    },
    async ({ need, limit }) => {
      type P = { product: string; description: string; list_price: number; similarity: number };
      let rows: P[];
      try {
        const [q] = await embed(env, [need]);
        rows = await forTenant(env, who, (query) => query<P>(
          `SELECT name AS product, description, list_price::float8 AS list_price,
                  (1 - (description_embedding <=> $2::vector))::float8 AS similarity
             FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL
            ORDER BY description_embedding <=> $2::vector, name LIMIT $3`, [who.orgId, toVector(q), limit]));
      } catch (err) {
        logDbError("find_products", err);
        return fail(DB_DOWN);
      }
      const products = rows.filter((r) => r.similarity >= thresholdFor(env)).map((r) => ({ ...r, similarity: round(r.similarity) }));
      if (products.length === 0) {
        return { content: [{ type: "text", text: "No product in the catalog matches that. Say so; don't suggest products from elsewhere." }], structuredContent: { abstained: true, products } };
      }
      const text = products.map((p) => `${p.product} (${p.list_price}): ${p.description} [similarity ${p.similarity}]`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { abstained: false, products } };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy document",
      description:
        "Admins only. Add a sales policy document for the company, or replace the existing one with the same id. Write it as numbered rules " +
        "(\"1. ...\" one per line) with an optional \"# Title\" first line; each rule becomes one searchable passage. Confirm the text with the user first.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        document_id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,60}$/, "Use lowercase letters, digits and dashes, e.g. \"delivery\"")
          .describe("Short id, e.g. \"delivery\". Using an existing id replaces that document."),
        text: z.string().max(100_000).describe("The document: optional \"# Title\" line, then numbered rules"),
      }),
      outputSchema: z.object({ document_id: z.string(), title: z.string(), passages: z.number(), replaced: z.boolean() }),
    },
    async ({ document_id, text }) => {
      // `replaced` overwrites the old version, hence destructiveHint above.
      if (who.role !== "admin") return fail(`403 Forbidden: only company admins can add policy documents. Your role is "${who.role}".`);
      if (text.length > MAX_DOC_CHARS) return fail(`The document is too large (${text.length} characters). The limit is ${MAX_DOC_CHARS}; split it into several documents.`);
      const { title, passages } = splitIntoPassages(text);
      if (passages.length === 0) return fail("No rules found. Write the document as numbered rules, one per line (\"1. ...\").");
      if (passages.length > MAX_PASSAGES) return fail(`Too many rules (${passages.length}); the limit is ${MAX_PASSAGES}. Split the document.`);
      const finalTitle = title || document_id;
      try {
        const vectors = await embed(env, passages.map((p) => p.content)); // before the transaction: no slow call while holding it open
        const replaced = await forTenant(env, who, async (query) => {
          const gone = await query(`DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING 1`, [who.orgId, document_id]);
          await query(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)`, [who.orgId, document_id, finalTitle]);
          await query(
            `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
             SELECT $1, $2, x.line, x.content, x.embedding::vector
             FROM unnest($3::int[], $4::text[], $5::text[]) AS x(line, content, embedding)`,
            [who.orgId, document_id, passages.map((p) => p.line), passages.map((p) => p.content), vectors.map(toVector)]);
          return gone.length > 0;
        });
        const result = { document_id, title: finalTitle, passages: passages.length, replaced };
        return { content: [{ type: "text", text: `${replaced ? "Replaced" : "Added"} "${finalTitle}" with ${passages.length} searchable rule(s).` }], structuredContent: result };
      } catch (err) {
        logDbError("add_policy_document", err);
        return fail("Could not save the document, and nothing changed. Wait a few seconds and try again.");
      }
    },
  );
}
