https://learn-mcp-step-11.huzaifarehan-dev.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

Stockroom asked for two things: a draft order that survives between messages, and an exact per-user rate limit after one customer's script hammered the write tools. Both live in a `UserState` Durable Object, one per signed-in user per company. The `/mcp` handler is still stateless (`createMcpHandler`), the object just sits behind it.

## What I built

| Piece | Where | What it does |
|---|---|---|
| `UserState` Durable Object | `src/user-state.ts` | Holds the user's draft order and the timestamps of their write calls in the last minute. SQLite-backed (`new_sqlite_classes`), since that's what the Free plan supports. |
| Object name | `userStateName()` in `src/user-state.ts` | `org:<orgId>:user:<userId>` from the step 7 `tenantObjectName` helper. Both ids come from the verified token, never from tool input. |
| Draft tools | `src/drafts.ts` | `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`. |
| One order path | `createOrder()` in `src/sales.ts` | I pulled the body of `create_order` into a function, so `create_order` and `submit_draft` save orders with the same code. |
| Rate limit | `limitWriteTools()` + `checkWriteLimit()` in `src/user-state.ts` | 20 write calls per user per minute (`WRITE_LIMIT_PER_MINUTE` in `wrangler.jsonc`). |
| Clean-up | `alarm()` in `UserState` | Clears a draft nobody touched for 24 hours. |

## Choices I made

- **One object per user per company, not per company.** A draft belongs to one person. If I keyed it by company, two reps would be editing the same draft. The company is still the first part of the name, so the same user id in two companies gets two separate objects (there's a test for this).
- **Rate limit on every write tool without touching each tool.** Instead of pasting a check into nine handlers, `limitWriteTools()` wraps `server.registerTool` once, before anything is registered. Any tool marked `readOnlyHint: false` checks the limit first. A test lists every tool from `tools/list` and fails if a write tool isn't in its table, so a write tool I add later can't skip the limit by accident.
- **Sliding window, counted inside the object.** The object handles one request at a time, so "read the count, then add one" can't be split by a parallel call. That's the whole reason it's a Durable Object and not KV (KV can be stale for a minute) or Neon (too heavy for a counter). A refused call isn't counted, so someone who waits gets back in on time. The error says how many seconds to wait, so the model can tell the user and retry.
- **Fails closed.** If the object can't be reached, the write doesn't run. I'd rather the user waits a few seconds than the limit silently disappears.
- **The draft is only cleared after the order is saved.** `submit_draft` saves the order in Neon first, then calls `clearDraftIf(version)`. If the user changed the draft in another chat while the order was being saved, the version won't match and the draft is kept, and the reply says so. If the order fails (no customer, a product deleted), nothing is saved and the draft stays so it can be fixed.
- **Names are checked when they're added.** `add_to_draft` looks the customer and products up in the catalog straight away and stores the catalog's spelling, so "gel pen blue" and "Gel Pen Blue" end up as one line and a typo is caught on that message, not at the end.
- **Alarm, not a cron.** Every change to the draft moves the object's alarm to 24 hours later. When it fires it checks `updated_at` again, so a draft touched in the meantime is kept and the alarm is set again. With no draft and no alarm the object just goes idle and Cloudflare evicts it from memory. Its storage stays.

## When I wouldn't use a Durable Object

Orders, customers and anything a manager reports on stay in Neon. A rough limit (say per IP) could use Cloudflare's built-in rate limiting binding instead, which is simpler, but it isn't exact per user, and Stockroom asked for exact.

## Deploy setup (different from step 10)

Better Auth's JWT plugin keeps the signing key in D1, encrypted with `BETTER_AUTH_SECRET`. So two Workers can only share a D1 if they share the secret too, and I never saved step 10's secret (the deploy script piped it straight into Wrangler). I also only have room for a few more D1 databases on the Free plan. So steps 11 to 15 share one new D1, `learn-mcp-steps-11-15-auth`, and one secret kept in `..\.env.steps-11-15` (git-ignored). I sign up once and the same account works on all five servers. Neon is the same `step-08` branch and the same two Hyperdrive configs as steps 8 to 10. Step 11 adds no Postgres tables.

## How to run it

```powershell
cd step-11-durable-objects
powershell -ExecutionPolicy Bypass -File .\deploy-step11.ps1
# connect https://learn-mcp-step-11.huzaifarehan-dev.workers.dev/mcp in Claude and ChatGPT, sign up, create a company, then:
powershell -ExecutionPolicy Bypass -File .\deploy-step11.ps1 -SeedOnly
```

The Durable Object shows up in the Cloudflare dashboard under Storage & Databases > Durable Objects > `learn-mcp-step-11_UserState`.

Tests run against a real Postgres (Neon test branch, or a local Postgres 16 with pgvector): set `TEST_DATABASE_URL` and `TEST_ENTERPRISE_DATABASE_URL`, then `npm test`.

## Tests

112 of 112 pass (13 files). New in `test/user-state.test.ts`:

- a draft built over three calls, then `submit_draft` creates one order and empties the draft;
- a failed submit (no customer) creates nothing and keeps the draft;
- unknown product or customer is refused and nothing changes; `clear_draft` is safe to repeat;
- the object name is `org:<orgId>:user:<userId>`, and the same user id in two companies never sees the other's draft;
- 20 write calls go through, the 21st is refused with "Wait N seconds", nothing changes, read tools aren't limited, another user has their own count;
- the count resets after a minute;
- every `readOnlyHint: false` tool is refused when the limit is full (and the list of write tools is checked against `tools/list`);
- the alarm clears a draft older than 24 hours and keeps a fresh one, re-arming for later.

The step 7 cross-tenant suite still passes.

## Try it

In Claude or ChatGPT, one message at a time:

1. "Start an order for Ayesha Khan."
2. "Add 10 Gel Pen Blue."
3. "Also 2 Staplers and a Desk Lamp."
4. "What's in my draft?"
5. "OK, submit it."

For the rate limit: "Clear my draft 25 times in a row." After 20 the tool says to wait, and the model should tell me why it's pausing.

## Screenshots

`claude.png` and `chatgpt.png` in this folder: a draft built over several messages, submitted, and the rate-limit error.

## Reflection

- Learned: a Durable Object is basically a tiny single-threaded server with its own storage, which is exactly what makes an exact counter easy.
- Hard: sharing D1 between steps broke because of the encrypted JWT key; I moved steps 11 to 15 onto one D1 with one shared secret.
- Next: queues in step 12, so a big import doesn't block a tool call.
