import { randomBytes } from "node:crypto";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// The sales tools are tested against a real Postgres the test run owns (the Neon step-06-test branch),
// never a mock: a mock can't catch a wrong SQL statement or a missing policy.
// TEST_DATABASE_URL is the OWNER role's connection string for that branch.
const ownerUrl = process.env.TEST_DATABASE_URL;
if (!ownerUrl) {
  throw new Error("Set TEST_DATABASE_URL to the Neon step-06-test branch first, e.g. $env:TEST_DATABASE_URL = \"postgresql://...\"");
}

// The Worker connects as sales_connector, like in production. Each test run gives it a fresh random password
// (test/postgres-setup.ts sets it right after the migrations), so no password is ever written down.
process.env.TEST_CONNECTOR_PASSWORD ??= randomBytes(24).toString("base64url");
const connectorUrl = new URL(ownerUrl);
connectorUrl.username = "sales_connector";
connectorUrl.password = process.env.TEST_CONNECTOR_PASSWORD;
// Wrangler's local Hyperdrive binding connects straight to this database.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl.toString();

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests run against a local D1 (sign-in tables) and the test Postgres branch (sales tables).
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-not-used-in-production-0123456789",
          // Only the matrix and query-check tests use the owner: to plant bugs and to run tools as a role that bypasses RLS.
          TEST_OWNER_URL: ownerUrl,
        },
        hyperdrives: { HYPERDRIVE: connectorUrl.toString() },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/postgres-setup.ts"], // applies db/migrations to the test branch once, before any test
    setupFiles: ["./test/apply-migrations.ts"],
    // One test file at a time: low-memory machines run out of memory otherwise, and the matrix test plants
    // a bug in a policy and then removes it. Generous timeouts: every check opens its own connection to Neon,
    // and from far away each one can take a second or two (the matrix makes dozens).
    fileParallelism: false,
    testTimeout: 180000,
    hookTimeout: 180000,
  },
});
