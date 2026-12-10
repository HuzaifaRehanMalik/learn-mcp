// Runs in Node before the tests: brings the test database up to the latest migration and gives the
// sales_connector role this run's password (see vitest.config.ts).
// @ts-expect-error plain .mjs script, no type declarations
import { migrate } from "../db/migrate.mjs";

export default async function () {
  await migrate(process.env.TEST_DATABASE_URL, () => {}, process.env.TEST_CONNECTOR_PASSWORD);
}
