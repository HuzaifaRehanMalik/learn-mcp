https://learn-mcp-step-13.huzaifarehan-dev.workers.dev/mcp

# Step 13 notes: long jobs with Cloudflare Workflows

Stockroom wants a yearly sales report that a manager signs off before it counts. Reading a year of orders, adding them up and waiting days for someone to approve doesn't fit in one tool call, and it shouldn't start over if something crashes halfway. So it's a Workflow: a list of named steps, where Cloudflare saves each step's result and resumes from the last finished one.

## What I built

| Piece | Where | What it does |
|---|---|---|
| `GenerateSalesReport` Workflow | `src/reports.ts` | The report itself, as named steps (below). Bound as `SALES_REPORT`, Workflow name `generate-sales-report-step-13`. |
| `start_sales_report` | `src/reports.ts` | Inserts a `sales_reports` row, creates a Workflow instance whose id is the run id, and returns that id at once. Default period: the last 12 full months; at most one year. |
| `get_report_status` | `src/reports.ts` | The Workflow's own status, the current step, any error, and once built a short summary plus the full report. |
| `approve_report` | `src/reports.ts` | Admins only. Sends the `approval` event to the run, but only for a run of their own company that is waiting for approval. |
| Table | `db/migrations/011_sales_reports.sql` | `sales_reports`, one row per run, with forced RLS like every company table. |

## The steps, and why each is safe to retry

| Step | What it does | Why running it twice is fine |
|---|---|---|
| `check starter` | Re-checks the run's tenant envelope in D1 | Read only |
| `count orders` | Counts the orders in the period | Read only (it also notes the current step, the same value again) |
| `read page N` | Reads 200 orders with their lines, keyset-paged on (order_date, order_id), folds them into partial totals | Read only; each page starts after the last order of the one before, from that step's saved result, so a page never repeats or skips |
| `compute totals` | Merges the pages: totals, by month, top 10 products and customers | Pure function, no I/O |
| `save report` | `UPDATE ... SET summary, status = 'awaiting_approval' WHERE run_id = ...` | Writing the same summary to the same row changes nothing |
| `wait for approval` | `step.waitForEvent("approval", 7 days)` | Not a step that runs code |
| `check approver` | Is the approver still an admin, and the starter still a member? | Read only |
| `publish` | `UPDATE ... SET status = 'published' WHERE status = 'awaiting_approval'` | The second time, nothing matches |

Each `step.do` has 3 retries with exponential backoff from 5 seconds and a 2 minute timeout. Pages return partial totals, not raw rows, so a step's saved result stays small (well under the 1 MiB limit) however big the year is. Money is added in cents so lots of small amounts don't drift.

## Waiting for approval

While it waits in `step.waitForEvent`, the instance is asleep: no CPU, no cost, nothing held in memory. Cloudflare wakes it when `approve_report` calls `sendEvent`, or after 7 days, when the run marks the report `expired`. Locally the engine says "running" during the wait, on Cloudflare it says "waiting".

## Tenant isolation and authority at run time

- The run's params are only the tenant envelope (company, user, request id from the token) plus the two dates the tool already checked. The company never comes from the model.
- The first step re-checks the envelope in D1, and every Neon query in every step goes through `forTenant()` (the step 7 tenant router).
- `get_report_status` and `approve_report` first look the run up in `sales_reports` for the caller's company. Another company's run id is "not found", so its Workflow is never even asked, let alone sent an event.
- Right before publishing, the Workflow re-checks that the approver is **still an admin** and the starter **still a member**. If either lost the right while it waited, the run ends as `refused` with the reason. Tests demote the approver between approval and publish, and remove the starter while the run waits; in both cases the report is not published.
- The approval event also carries the company, and the run refuses an event from another company.

## How to run it

```powershell
cd step-13-cloudflare-workflows
powershell -ExecutionPolicy Bypass -File .\deploy-step13.ps1
```

The script creates this step's own import queues (a queue can only have one consumer Worker, so step 12 keeps `order-imports` and step 13 has `order-imports-step-13`), applies migration 011 to both databases on `step-08`, and deploys. The Workflow is created by the deploy. In the dashboard: Compute (Workers) > Workflows > `generate-sales-report-step-13` lists every run with its steps, retries and the event it waits for.

To see a retry for real: in the dashboard pick a run and look at a step's attempts. In tests, `introspectWorkflow` makes `read page 1` fail twice and the run still finishes.

## Tests

134 of 134 pass (15 files). New in `test/reports.test.ts`: totals merged exactly, the default period, a full year read in two pages whose totals match `answer_business_question` for the same dates, a member refused at approval and an admin's approval published, a period over a year refused, a step that fails twice and is retried, another company unable to see or approve a run, the demoted approver, the removed starter, and an approval event from another company. The matrix test now covers `sales_reports` too.

## Try it

1. "Start a sales report for the last 12 months."
2. "How is the report going?" until it's built.
3. "Show me the summary." then, as an admin, "Approve it."
4. "Is it published?"

## Screenshots

`claude.png` and `chatgpt.png` in this folder: a report started, checked until it's built, and approved.

## Reflection

- Learned: in a Workflow the code between steps runs again on every replay, so anything that touches the outside world has to sit inside a `step.do`.
- Hard: making the paging deterministic. The next page's cursor comes from the previous step's saved result, not from a variable that a replay would lose.
- Next: step 14 turns this same Workflow into an MCP task.
