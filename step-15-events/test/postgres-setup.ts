// Runs in Node before the tests: brings both test databases up to the latest migration, gives the
// sales_connector role this run's password (see vitest.config.ts), and loads the sales policies.
// @ts-expect-error plain .mjs script, no type declarations
import { migrateAll } from "../db/migrate-all.mjs";
// @ts-expect-error plain .mjs script, no type declarations
import { loadPolicies } from "../scripts/embed.mjs";
import { testEmbed } from "../src/retrieval";

export default async function () {
  const env = { DATABASE_URL: process.env.TEST_DATABASE_URL, ENTERPRISE_DATABASE_URL: process.env.TEST_ENTERPRISE_DATABASE_URL };
  await migrateAll(env, () => {}, process.env.TEST_CONNECTOR_PASSWORD);
  // Step 8: two companies with different policies, embedded with the test embedder (the Worker uses it too in tests).
  // "demo" (shared tier) gets set a (15% discount limit); "ent-co" (dedicated tier) gets set b (10%).
  const embedder = { name: "test", embed: async (texts: string[]) => texts.map(testEmbed) };
  await loadPolicies(env.DATABASE_URL, "demo", "a", embedder, () => {});
  await loadPolicies(env.ENTERPRISE_DATABASE_URL, "ent-co", "b", embedder, () => {});
}
