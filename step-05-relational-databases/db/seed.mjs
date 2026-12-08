// Copies the demo company's sales into your own company, so your signed-in account sees data.
// Run: npm run db:seed -- <your organization id>   (find it with the wrangler d1 command in NOTES.md)
// Safe to run twice: rows that already exist are skipped.
import { fileURLToPath } from "node:url";
import pg from "pg";

// Same columns, new org_id. Parents before children, so every foreign key finds its row.
const TABLES = [
  ["staging.flat_sales", "order_id, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity"],
  ["customers", "customer_id, name, email, city"],
  ["categories", "category_id, name"],
  ["products", "product_id, category_id, name, list_price"],
  ["orders", "order_id, customer_id, order_date"],
  ["order_items", "order_id, product_id, quantity, unit_price"],
];

export async function seed(connectionString, orgId, log = console.log) {
  if (!connectionString) throw new Error("DATABASE_URL is not set. Put it in .dev.vars or set $env:DATABASE_URL.");
  if (!orgId || orgId === "demo") throw new Error("Usage: npm run db:seed -- <your organization id>");
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => log(`Postgres connection error: ${err.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    // flat_sales has no natural key, so copy it only if this company has none yet.
    const { rows } = await client.query("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    for (const [table, cols] of TABLES) {
      if (table === "staging.flat_sales" && rows[0].n > 0) continue;
      const conflict = table === "staging.flat_sales" ? "" : " ON CONFLICT DO NOTHING";
      const res = await client.query(
        `INSERT INTO ${table} (org_id, ${cols}) SELECT $1, ${cols} FROM ${table} WHERE org_id = 'demo'${conflict}`,
        [orgId],
      );
      log(`${table}: ${res.rowCount} row(s) copied`);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  seed(process.env.DATABASE_URL, process.argv[2]).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
