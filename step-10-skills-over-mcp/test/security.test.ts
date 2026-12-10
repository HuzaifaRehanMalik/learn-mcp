import { describe, expect, it } from "vitest";
import { connectorUrl, ownerUrl, withClient } from "./helpers";

// The database rules from book lessons 19.8 and 19.10, checked against the real test database.
const ourSchemas = "n.nspname IN ('public', 'staging')";

describe("the connector role (what the Worker logs in as)", () => {
  it("has NOBYPASSRLS and no admin powers, and inherits none from a role that has them", async () => {
    const [role] = await withClient(ownerUrl(), async (c) => (await c.query(
      `SELECT r.rolbypassrls, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
              EXISTS (SELECT 1 FROM pg_roles g WHERE pg_has_role(r.oid, g.oid, 'MEMBER') AND g.oid <> r.oid
                        AND (g.rolbypassrls OR g.rolsuper)) AS member_of_bypass_role
       FROM pg_roles r WHERE r.rolname = 'sales_connector'`)).rows);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, member_of_bypass_role: false });
  });

  it("can't change the schema", async () => {
    for (const ddl of ["CREATE TABLE public.sneaky (id int)", "ALTER TABLE orders ADD COLUMN sneaky int", "DROP TABLE order_items"]) {
      const err = await withClient(connectorUrl(), (c) => c.query(ddl).then(() => null, (e) => e));
      expect(err?.code, ddl).toBe("42501"); // insufficient_privilege
    }
  });
});

describe("gaps row-level security doesn't cover (lesson 19.10)", () => {
  it("neither role may TRUNCATE any table (RLS doesn't apply to TRUNCATE)", async () => {
    const rows = await withClient(ownerUrl(), async (c) => (await c.query(
      `SELECT format('%s.%s', n.nspname, cl.relname) AS t, r.rolname
       FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
       CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ('sales_connector', current_user)) r
       WHERE cl.relkind IN ('r', 'p') AND ${ourSchemas} AND has_table_privilege(r.rolname, cl.oid, 'TRUNCATE')`)).rows);
    expect(rows).toEqual([]);
  });

  it("the connector can't run a SECURITY DEFINER function", async () => {
    const rows = await withClient(ownerUrl(), async (c) => (await c.query(
      `SELECT p.oid::regprocedure::text AS fn
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege('sales_connector', n.oid, 'USAGE')
         AND has_function_privilege('sales_connector', p.oid, 'EXECUTE')`)).rows);
    expect(rows).toEqual([]);
  });

  it("the connector can't read a view that isn't security_invoker, or any materialized view", async () => {
    const rows = await withClient(ownerUrl(), async (c) => (await c.query(
      `SELECT format('%s.%s', n.nspname, cl.relname) AS v
       FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
       WHERE cl.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege('sales_connector', cl.oid, 'SELECT')
         AND (cl.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY(cl.reloptions), false))`)).rows);
    expect(rows).toEqual([]);
  });
});
