// Applies db/migrations/NNN_*.sql in order, once each, and records them in public.schema_migrations.
// Run: npm run db:migrate   (reads DATABASE_URL and CONNECTOR_PASSWORD from the environment, or from .dev.vars)
// DATABASE_URL is the OWNER role's connection string: only these scripts use it, never the Worker.
// Migrations run as the owner. A migration that writes business rows after 005 must first set the company
// with set_config('app.tenant_id', ..., true), because row-level security is forced on those tables.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const dir = fileURLToPath(new URL("./migrations/", import.meta.url));

export async function migrate(connectionString, log = console.log, connectorPassword = undefined) {
  if (!connectionString) throw new Error("DATABASE_URL is not set. Put it in .dev.vars or set $env:DATABASE_URL.");
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => log(`Postgres connection error: ${err.message}`));
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    // shortcut: no lock, so two runs at the same moment could race; add pg_advisory_lock if CI ever runs this in parallel
    const done = new Set((await client.query("SELECT name FROM public.schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(dir + file, "utf8");
      // Each file runs in its own transaction: it applies completely or not at all.
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        log(`applied ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed, nothing from it was applied: ${err.message}`);
      }
    }
    log(`${files.length} migration file(s), ${files.length - done.size} newly applied.`);
    // The connector role (made in 005) can log in only once it has a password. The password never goes in git.
    if (connectorPassword) {
      await client.query(`ALTER ROLE sales_connector WITH LOGIN PASSWORD ${client.escapeLiteral(connectorPassword)}`);
      log("sales_connector can log in with CONNECTOR_PASSWORD.");
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate(process.env.DATABASE_URL, console.log, process.env.CONNECTOR_PASSWORD).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
