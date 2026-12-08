import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// The sales tools are tested against a real Postgres the test run owns (the Neon step-05-test branch),
// never a mock: a mock can't catch a wrong SQL statement.
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("Set TEST_DATABASE_URL to the Neon step-05-test branch first, e.g. $env:TEST_DATABASE_URL = \"postgresql://...\"");
}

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
          DATABASE_URL: testDatabaseUrl,
        },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/postgres-setup.ts"], // applies db/migrations to the test branch once, before any test
    setupFiles: ["./test/apply-migrations.ts"],
    // One test file at a time and a 20 s timeout: low-memory machines run out of memory and time otherwise.
    fileParallelism: false,
    testTimeout: 20000,
  },
});
