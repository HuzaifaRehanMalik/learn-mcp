https://learn-mcp-step-14.huzaifarehan-dev.workers.dev/mcp

# Step 14 notes: the report as an MCP task

In step 13 the model had to know my own `start_sales_report` / `get_report_status` pair. With the Tasks extension (`io.modelcontextprotocol/tasks`) a client that supports it can follow the job on its own: `generate_sales_report` returns a task handle straight away, and the client calls `tasks/get` until it's done. The engine is still the step 13 Workflow.

## What I built

| Piece | Where | What it does |
|---|---|---|
| `generate_sales_report` | `src/tasks.ts` | If the request's client capabilities include the Tasks extension, returns a `CreateTaskResult` (`resultType: "task"`, `taskId`, `status: "working"`, `ttlMs`, `pollIntervalMs`). Otherwise it falls back to returning a run id, like `start_sales_report`. |
| `tasks/get` | `src/tasks.ts` (`toTask`) | Maps the run to a task status. |
| `tasks/update` | `src/tasks.ts` | Takes the user's answer to the size question and sends it to the Workflow as a `size-answer` event. |
| `tasks/cancel` | `src/tasks.ts` | Terminates the Workflow instance and records the run as cancelled. |
| Size question | `GenerateSalesReport` in `src/reports.ts` | For a period over a year: writes the question to `input_request`, then waits in `step.waitForEvent("size-answer", 1 day)`. |
| `TaskStatus` widget | `ui/task-status.tsx`, served on `get_report_status` | Shows progress (a bar while it reads pages), then the finished report. It re-checks every 3 seconds through the host and stops at an end state. |
| Migration | `db/migrations/012_report_tasks.sql` | Adds `cancelled` to the allowed statuses and the `input_request` column. Additive, so the step 13 server keeps working on the same table. |

The extension is advertised in `server/discover` (`capabilities.extensions["io.modelcontextprotocol/tasks"]`), and I only return a task to a client that put the extension in that request's capabilities, as the spec says.

## How a task maps to the Workflow

The task id **is** the Workflow instance id, which is also the key of the run's `sales_reports` row. So any copy of the stateless Worker can answer for any task: nothing is kept in memory.

| The run | Task status |
|---|---|
| reading orders | `working`, with the current step as `statusMessage` ("read page 2 of 3") |
| `input_request` set | `input_required`, with `inputRequests.confirm_size` = an `elicitation/create` form with one boolean, `confirm` |
| report saved (awaiting approval, published, or later refused/expired) | `completed`, with `result` = the report as a normal tool result (`content` + `structuredContent`) |
| user said no / didn't answer in a day / was removed / cancelled | `cancelled`, with the reason in `statusMessage` |
| refused before a report existed, or the Workflow errored | `failed`, with a JSON-RPC `error` |

The approval from step 13 is still there, but it's no longer part of the task: the task is "build me the report", and it completes once the report is saved. Approving is a separate decision an admin makes with `approve_report`.

One thing I found while building it: the SDK lifts `inputResponses` out of the `tasks/update` params onto `ctx.mcpReq.inputResponses` (the same place multi-round-trip requests use), so the handler reads it from there.

## Tenant isolation and authority at run time

- `tasks/get`, `tasks/update` and `tasks/cancel` all start by finding the run in `sales_reports` for the **caller's** company. A task id from another company reads exactly like a made-up one ("Task ... not found"), and its Workflow is never even looked up. Tests check all three methods with another company's id.
- `tasks/update` also needs the **same user** who started the task. Another member of the same company gets an error and the task keeps waiting.
- `tasks/cancel` is allowed for the starter or a company admin.
- When the answer arrives, the Workflow re-checks in D1 that the starter is still a member. If they were removed while the task waited in `input_required`, the task is cancelled with "was removed from the company while it waited for their answer" instead of continuing. In production the `/mcp` gate would already refuse a removed user's next request; the Workflow check covers an answer that got through anyway.

## Client support

Tasks is an extension, so a client has to opt in. When I checked the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), Tasks wasn't listed for Claude or ChatGPT. So in both apps the server uses the fallback: `generate_sales_report` returns a run id and the model follows it with `get_report_status`, which shows the TaskStatus widget. The rest of the server works as before. I tested the real task flow (`server/discover`, task handle, `tasks/get`, `tasks/update`, `tasks/cancel`) with requests built the 2026-07-28 way in `test/tasks.test.ts`. (Re-check the matrix on the day you test and update this paragraph if it changed.)

## How to run it

```powershell
cd step-14-tasks
powershell -ExecutionPolicy Bypass -File .\deploy-step14.ps1
```

Same setup as step 13, with this step's own queues and Workflow (`generate-sales-report-step-14`), plus migration 012.

Test plan per client:

- **Claude / ChatGPT (no Tasks yet):** "Generate a sales report for the last 12 months." Then "How is it going?" The TaskStatus widget shows progress, then the report. For cancelling, ask in a client that supports Tasks, or use the Inspector.
- **A client with Tasks (for example the MCP Inspector, if your version supports it):** connect to the URL, call `generate_sales_report` with `from` 2025-06-01 and `to` 2026-11-30, then `tasks/get` with the task id until `input_required`, answer with `tasks/update` (`{"confirm_size": {"action": "accept", "content": {"confirm": true}}}`), and `tasks/get` again until `completed`. Start another one and send `tasks/cancel` while it waits.

## Tests

145 of 145 pass (16 files) on a fresh test database. New in `test/tasks.test.ts`: the extension in `server/discover`; a task handle, then working, then completed with the report (243 orders); the fallback without Tasks (and a period over a year refused there); `input_required` with the form, then "yes" completes it; "no" cancels it; another member can't answer; the user removed while waiting gets the task cancelled; `tasks/cancel` terminates the Workflow run; another company's task id refused by get, update and cancel; another member can't cancel but an admin can; a made-up id is not found.

Note: the step 7 matrix test "catches planted bug 3" looks at the 20 newest order ids across all companies, so it expects a fresh test branch. On a test database reused for many runs, the import tests' orders push the demo company's ids out of that window.

## Screenshots

`claude.png` and `chatgpt.png` in this folder: a report running and finishing in the TaskStatus widget (the fallback path, since neither app supports Tasks yet), plus the client support note above.

## Reflection

- Learned: Tasks is mostly a mapping problem; once the task id is the Workflow id, every status is one lookup away.
- Hard: the answer to the form didn't arrive where I expected, the SDK moves `inputResponses` onto the request context.
- Next: events in step 15, so the server can tell the client when something happens.
