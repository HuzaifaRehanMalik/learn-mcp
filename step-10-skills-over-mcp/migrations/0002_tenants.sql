-- Step 7: which isolation tier each company is on. Kept in D1 next to the companies, because the tenant
-- router must know the tier BEFORE it can pick a Postgres database. No row = shared tier.
-- Make a company dedicated (operator only, never a tool):
--   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "INSERT INTO tenants (org_id, tier, db_binding) VALUES ('<orgId>', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
CREATE TABLE tenants (
  org_id TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  db_binding TEXT,
  CHECK ((tier = 'shared' AND db_binding IS NULL) OR (tier = 'dedicated' AND db_binding GLOB 'HYPERDRIVE_*'))
);
