import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests run against a local D1, so they need the Better Auth tables and a test-only URL and secret.
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-not-used-in-production-0123456789",
        },
      },
    })),
  ],
  // One test file at a time and a 20 s timeout: the office PC runs out of memory and time otherwise.
  test: { setupFiles: ["./test/apply-migrations.ts"], fileParallelism: false, testTimeout: 20000 },
});
