-- 010 (step 12): bulk order imports that run in the background through a queue.
-- Same rules as every company table: org_id in every key, RLS enabled AND forced, USING + WITH CHECK.

-- One row per import: who started it, how big it is, and whether it is still running.
CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      text        NOT NULL CHECK (import_id ~ '^imp_[a-z0-9]{8,40}$'),
  started_by     text        NOT NULL, -- the user id from the token; get_import_status shows a user only their own imports
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused')),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_batches  integer     NOT NULL CHECK (total_batches >= 1),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

-- One row per CSV row once it has been handled: done (with the order it created) or failed (with why).
-- The primary key (company, import, row number) is what makes a retried queue message safe: a row that
-- already has a record here is skipped, so it can never create a second order.
CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  text    NOT NULL,
  row_number integer NOT NULL CHECK (row_number >= 1),
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  order_id   text,
  error      text,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  CHECK ((status = 'done' AND order_id IS NOT NULL) OR (status = 'failed' AND error IS NOT NULL))
);

GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO sales_connector;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;

DO $$
DECLARE t regclass;
BEGIN
  FOREACH t IN ARRAY ARRAY['imports'::regclass, 'import_rows'::regclass] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %s
                        USING (org_id = current_setting('app.tenant_id', true))
                        WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
