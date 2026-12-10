// Loads a company's sales policies (one passage per rule) and embeds its product descriptions.
// Run: npm run embed -- <orgId> <a|b> [--enterprise]      e.g. npm run embed -- demo a
//   a / b      which policy set in policies/company-<set>/ to load (b has the lower discount limit)
//   database   EMBED_DATABASE_URL if set, else ENTERPRISE_DATABASE_URL with --enterprise, else DATABASE_URL.
//              The sales_connector role is enough: every write goes through RLS with the company set.
// Safe to re-run: each document is replaced as a whole, in one transaction per company.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { splitIntoPassages, toVector } from "../src/retrieval.ts";
import { getEmbedder } from "./embedder.mjs";

const root = fileURLToPath(new URL("../policies/", import.meta.url));

export async function loadPolicies(connectionString, orgId, set, embedder, log = console.log) {
  const dir = `${root}company-${set}/`;
  const docs = [];
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()) {
    const { title, passages } = splitIntoPassages(await readFile(dir + file, "utf8"));
    docs.push({ id: file.replace(/\.md$/, ""), title, passages });
  }
  const texts = docs.flatMap((d) => d.passages.map((p) => p.content));
  const vectors = await embedder.embed(texts);
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => log(`Postgres connection error: ${err.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let k = 0;
    for (const d of docs) {
      await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, d.id]);
      await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, d.id, d.title]);
      for (const p of d.passages) {
        await client.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
          [orgId, d.id, p.line, p.content, toVector(vectors[k++])]);
      }
      log(`${orgId}: ${d.id} (${d.passages.length} passages)`);
    }
    const { rows } = await client.query("SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id", [orgId]);
    const pv = rows.length ? await embedder.embed(rows.map((r) => r.description)) : [];
    for (let i = 0; i < rows.length; i++) {
      await client.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [orgId, rows[i].product_id, toVector(pv[i])]);
    }
    log(`${orgId}: ${rows.length} product description(s) embedded`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const enterprise = args.includes("--enterprise");
  const [orgId = "demo", set = "a"] = args.filter((a) => !a.startsWith("--"));
  if (!["a", "b"].includes(set)) throw new Error("Policy set must be a or b");
  const url = process.env.EMBED_DATABASE_URL ?? (enterprise ? process.env.ENTERPRISE_DATABASE_URL : process.env.DATABASE_URL);
  const embedder = await getEmbedder();
  try {
    if (!url) throw new Error("Set EMBED_DATABASE_URL (or DATABASE_URL / ENTERPRISE_DATABASE_URL in .dev.vars).");
    console.log(`Embedding with ${embedder.name} into company ${orgId}, policy set ${set}`);
    await loadPolicies(url, orgId, set, embedder);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    await embedder.dispose();
  }
}
