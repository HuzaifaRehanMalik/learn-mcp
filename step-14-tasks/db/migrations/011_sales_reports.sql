-- 011 (step 13): sales reports built by the generate-sales-report Workflow.
-- One row per Workflow run. The run id IS the Workflow instance id, so a status check can find both.
-- Same rules as every company table: org_id in every key, RLS enabled AND forced, USING + WITH CHECK.
CREATE TABLE sales_reports (
  org_id         text        NOT NULL,
  run_id         text        NOT NULL CHECK (run_id ~ '^rpt_[a-z0-9]{8,40}$'),
  started_by     text        NOT NULL, -- the user id from the token: the report is theirs
  period_from    date        NOT NULL,
  period_to      date        NOT NULL CHECK (period_to >= period_from),
  status         text        NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step   text        NOT NULL DEFAULT 'queued',
  summary        jsonb,       -- the finished report: totals, by month, top products, top customers
  approved_by    text,
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id)
);

GRANT SELECT, INSERT, UPDATE ON sales_reports TO sales_connector;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, CURRENT_USER;
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
