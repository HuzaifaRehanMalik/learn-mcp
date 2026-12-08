// Runs in Node before the tests: brings the test database up to the latest migration.
// @ts-expect-error plain .mjs script, no type declarations
import { migrate } from "../db/migrate.mjs";

export default async function () {
  await migrate(process.env.TEST_DATABASE_URL, () => {});
}
