// Runs the same numbered migrations on EVERY tenant database: the shared one and each dedicated one.
// Run: npm run db:migrate:all
//   DATABASE_URL            the shared database (owner role)
//   ENTERPRISE_DATABASE_URL the dedicated "enterprise" database (owner role). Add more *_DATABASE_URL
//                           names to TENANT_DATABASES below when you add a dedicated company.
import { fileURLToPath } from "node:url";
import { migrate } from "./migrate.mjs";

const TENANT_DATABASES = ["DATABASE_URL", "ENTERPRISE_DATABASE_URL"];

export async function migrateAll(env = process.env, log = console.log, connectorPassword = env.CONNECTOR_PASSWORD) {
  for (const name of TENANT_DATABASES) {
    if (!env[name]) throw new Error(`${name} is not set. Put it in .dev.vars.`);
    log(`--- ${name}`);
    await migrate(env[name], log, connectorPassword);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrateAll().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
