-- 009 (step 10): each company's playbook settings, which the server renders into that company's
-- company-playbook skill. Plain data with tight limits: the skill quotes it, it never becomes instructions.
-- Same rules as every business table: org_id in the key, RLS enabled AND forced, no TRUNCATE.
CREATE TABLE company_playbooks (
  org_id          text PRIMARY KEY,
  monthly_target  numeric(14, 2) NOT NULL CHECK (monthly_target >= 0),          -- revenue target per month
  product_terms   text NOT NULL CHECK (char_length(product_terms) <= 600),       -- e.g. "Pens ship in boxes of 12"
  sign_off_steps  text[] NOT NULL CHECK (cardinality(sign_off_steps) <= 6),      -- who approves what, in order
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text
);
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO sales_connector;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER;

SELECT set_config('app.tenant_id', 'demo', true);
INSERT INTO company_playbooks (org_id, monthly_target, product_terms, sign_off_steps, updated_by)
VALUES ('demo', 450000, 'Pens and markers are sold in boxes of 12. Furniture ships within 10 working days.',
        ARRAY['Orders above 50000 need the sales manager''s approval', 'Discounts above 15% need the finance head''s approval'], 'migration');
