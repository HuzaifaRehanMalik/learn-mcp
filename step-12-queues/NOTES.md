https://learn-mcp-step-12.huzaifarehan-dev.workers.dev/mcp

# Step 12 notes: background work with Queues

Stockroom wants to drop in a CSV of a few hundred orders without the chat hanging while each one is saved. So the tool doesn't save anything itself. It checks the file, records the import, puts the rows on a queue and answers straight away with an import id. The same Worker consumes the queue in the background.

## What I built

| Piece | Where | What it does |
|---|---|---|
| `bulk_import_orders` | `src/imports.ts` | Checks the header and size, records a row in `imports`, splits the rows into batches of 50 and sends them to `order-imports` with `sendBatch`, each wrapped in the step 7 tenant envelope. Returns the import id. |
| Queue consumer | `handleImportQueue()` / `handleImportMessage()` in `src/imports.ts`, `queue()` in `src/index.ts` | Re-checks the envelope, then saves each row as an order through the tenant router and records the result in `import_rows`. |
| `get_import_status` | `src/imports.ts` | Rows done, rows failed (first 10 with reasons, plus how many more), rows still waiting, and `finished`. |
| Tables | `db/migrations/010_imports.sql` | `imports` and `import_rows`, both with forced RLS like every company table. |
| Queues | `wrangler.jsonc` | `order-imports` (producer and consumer) and `order-imports-dlq` (dead-letter queue, also consumed). |
| Sample file | `samples/orders-sample.csv` | 12 rows, 3 of them bad on purpose (unknown product, quantity "two", unknown customer). |

One CSV row is one order with one product. Header: `customer_email,product,quantity,order_date` (order_date optional, columns in any order). Limits: 1000 rows and 100,000 characters, because the CSV travels inside the tool call and passes through the model's context.

## Queue settings and why

- `max_batch_size: 10`, `max_batch_timeout: 5`: the consumer gets up to 10 messages (500 rows) at once, or whatever arrived in 5 seconds. Small imports don't wait long, big ones don't open hundreds of connections.
- `max_retries: 3`: a message that keeps failing is tried 4 times. I back off 5, 10, 20 seconds with `message.retry({ delaySeconds })`.
- `dead_letter_queue: order-imports-dlq`: after the last try the message is parked there instead of being lost. The Worker also consumes the DLQ, but only to record those rows as failed ("could not be processed after several tries") so the import can finish and the user sees which rows to send again.

## How the consumer stays idempotent

Queues deliver at least once, so the same batch can arrive twice (a retry after a timeout, for example). Every handled row gets a record in `import_rows` keyed by (company, import, row number), written **in the same transaction** as its order. Before saving a row, the consumer checks for that record and skips the row if it's there. Because order and record commit together, there's no moment where the order exists without its record. On top of that, an advisory lock per import makes a duplicate delivery running in parallel wait and then skip everything. Tests prove a message delivered twice, and a partial batch redelivered, both create each order once.

## Which errors retry and which don't

- **Retry:** anything thrown that isn't about the data: Neon or Hyperdrive unreachable, D1 unreachable during the envelope check, a timeout. The whole message is retried, and rows already committed are skipped next time.
- **Don't retry, record the row as failed:** a bad email, quantity or date, a customer or product not in the catalog, a Postgres data error (class 22 or 23). Retrying can't fix those. A `SAVEPOINT` per row means one bad row rolls back only itself.
- **Don't retry, stop the import:** the starter was removed from the company, or their role can't import. The import is marked `refused` with the reason.
- **Don't retry, drop:** a malformed message, or one naming an import the envelope's company and user don't own.

## Tenant isolation and authority at run time

- The company comes only from the message's envelope, and `checkEnvelope()` re-reads membership and role from D1 before anything is written, so the answer is the same as a fresh request would get.
- If the starter has been removed (or their role can't import), the remaining batches are refused instead of written. `test/imports.test.ts` removes a member between batch 1 and batch 2 and checks that only batch 1's orders exist and the import says why it stopped.
- The consumer only writes into an import that belongs to the envelope's company and was started by the envelope's user. A message with a forged envelope (another company, or another member) writes nothing.
- `get_import_status` shows an import only to the person who started it. Another company's id, someone else's id and a made-up id all read the same: not found.

## Later: file uploads

Right now the CSV goes through the model, which is why the limit is small. Once clients support MCP's File Uploads extension, `bulk_import_orders` would hand the client a pre-signed upload URL for Cloudflare R2 under an `org:<orgId>:imports:<import_id>.csv` key, and the queue message would carry that key instead of the rows. The consumer would read its batch from R2, and the bytes would never pass through the model.

## How to run it

```powershell
cd step-12-queues
powershell -ExecutionPolicy Bypass -File .\deploy-step12.ps1
```

The script creates the two queues, applies migration 010 to both databases on the `step-08` branch (without touching `sales_connector`'s password, so steps 8 to 10 keep working), and deploys. It shares step 11's sign-in database, so the same account and companies work here. In the dashboard: Storage & Databases > Queues > `order-imports` (and `order-imports-dlq`) shows messages, consumers and retries.

## Tests

125 of 125 pass (14 files). New in `test/imports.test.ts`: CSV quotes and CRLF, header and size errors, a 60-row import through the real local queue with 3 bad rows (57 done, 3 failed with the right reasons), a message delivered twice, a partial batch redelivered, ack vs retry during a database outage, the DLQ path, the member removed mid-import, a forged envelope, someone else's import, and status visible only to the starter. The matrix test now covers `imports` and `import_rows` too.

## Try it

1. "Import these orders:" and paste `samples/orders-sample.csv`.
2. "How is the import going?" until it says finished.
3. "Which rows failed and why?"

## Screenshots

`claude.png` and `chatgpt.png` in this folder: the import being started, and its status with the failed rows.

## Reflection

- Learned: at-least-once delivery means the consumer has to be the careful one; saving the order and its record in one transaction made "skip what's done" simple.
- Hard: deciding which errors should retry. Bad data should never retry, a dead database always should.
- Next: Workflows in step 13, for jobs with several steps that each need to survive a crash.
