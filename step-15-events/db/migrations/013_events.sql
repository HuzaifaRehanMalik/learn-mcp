-- 013 (step 15): business events (MCP Events extension, poll delivery).
-- One row per event occurrence, per company. seq is a per-company position: the Worker takes a per-company
-- advisory lock to write one, so seq order is commit order and a poll cursor never skips an event.
-- event_id is stable for the upstream fact (the order id, or month + threshold), so a duplicate queue
-- delivery hits the UNIQUE constraint and is ignored.
-- Same rules as every company table: org_id in every key, RLS enabled AND forced, USING + WITH CHECK.
CREATE TABLE events (
  org_id      text        NOT NULL,
  seq         integer     NOT NULL CHECK (seq >= 1),
  event_id    text        NOT NULL CHECK (event_id ~ '^evt_[a-z0-9_.-]{1,80}$'),
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  data        jsonb       NOT NULL,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);

GRANT SELECT, INSERT ON events TO sales_connector;
REVOKE TRUNCATE ON events FROM PUBLIC, CURRENT_USER;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
