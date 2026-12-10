-- 005: production data access. Two roles and row-level security (book lessons 19.8, 19.9 and 19.10).
--
-- The OWNER role (neondb_owner, the one in DATABASE_URL) runs migrations and owns every table.
-- The CONNECTOR role (sales_connector) is the only role the Worker uses, through Hyperdrive. It can read and
-- write business rows, but it can't change the schema, and it has NOBYPASSRLS, so every policy below applies to it.
--
-- Why in SQL and not the Neon console: a role made in the console or the API joins neon_superuser and gets
-- BYPASSRLS, which skips every policy. A role made here gets exactly the attributes written here.
-- It starts with NOLOGIN; `npm run db:migrate` sets its password from CONNECTOR_PASSWORD (never stored in git).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'sales_connector') THEN
    CREATE ROLE sales_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
-- If the role already existed (say someone made it in the console), test/security.test.ts fails on its BYPASSRLS.

-- Least privilege: read and write business rows, nothing else.
REVOKE CREATE ON SCHEMA public FROM PUBLIC; -- nobody but the owner may create tables, views or functions
GRANT USAGE ON SCHEMA public, staging TO sales_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO sales_connector;
GRANT SELECT ON staging.flat_sales TO sales_connector; -- compare_designs reads the old spreadsheet, nothing more

-- Row-level security doesn't apply to TRUNCATE, so neither role may TRUNCATE (lesson 19.10).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, CURRENT_USER;

-- A SECURITY DEFINER function runs as its owner and would skip the policies. We have none, and new
-- functions are not callable by the connector unless a migration grants it on purpose.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Row-level security on EVERY table that holds a company's rows (every table with an org_id column).
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, so no role we connect as skips them by accident.
--   USING       = which rows a query may see, update or delete.
--   WITH CHECK  = which rows a query may write: never a row for another company.
-- current_setting('app.tenant_id', true) is NULL (or '') when no company is set, and org_id = NULL is never
-- true, so a query with no company sees nothing: the policy fails closed.
-- The policy is for all roles (no TO clause): the connector, and the owner when it doesn't bypass RLS.
DO $$
DECLARE t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %s
                        USING (org_id = current_setting('app.tenant_id', true))
                        WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
-- A table added by a later migration needs the same three statements. test/matrix.test.ts fails until it has them.
