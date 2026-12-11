-- 006 (step 7): per-company settings. Same rules as every business table: org_id in the key,
-- row-level security enabled AND forced, USING + WITH CHECK, no TRUNCATE.
CREATE TABLE company_settings (
  org_id            text PRIMARY KEY,
  currency          text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12), -- month, 1 = January
  sales_threshold   numeric(12, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0), -- orders above this need sign-off
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text
);
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_settings TO sales_connector; -- no DELETE: closing a company is an operator job
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;

-- The demo company's settings (RLS is forced, so set the company first, for this transaction only).
SELECT set_config('app.tenant_id', 'demo', true);
INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
VALUES ('demo', 'PKR', 7, 50000, 'migration');
