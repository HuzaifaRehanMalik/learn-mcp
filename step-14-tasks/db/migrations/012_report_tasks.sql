-- 012 (step 14): the sales report as an MCP task.
-- A run can now also end 'cancelled' (tasks/cancel, a "no" to the size question, or a starter removed while
-- it waited), and it can wait for the user's answer: input_request holds the question while it is open.
-- Additive: step 13's server never writes 'cancelled' or input_request, so it keeps working on this table.
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
ALTER TABLE sales_reports ADD COLUMN input_request jsonb; -- { "key": "confirm_size", "message": "...", "orders": n, "days": n }
