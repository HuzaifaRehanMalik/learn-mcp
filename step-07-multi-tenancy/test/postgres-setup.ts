// Runs in Node before the tests: brings the test database up to the latest migration and gives the
// sales_connector role this run's password (see vitest.config.ts).
// Step 7: every tenant database gets the same migrations (the shared one and the dedicated one).
// @ts-expect-error plain .mjs script, no type declarations
import { migrateAll } from "../db/migrate-all.mjs";

export default async function () {
  const env = { DATABASE_URL: process.env.TEST_DATABASE_URL, ENTERPRISE_DATABASE_URL: process.env.TEST_ENTERPRISE_DATABASE_URL };
  await migrateAll(env, () => {}, process.env.TEST_CONNECTOR_PASSWORD);
}
