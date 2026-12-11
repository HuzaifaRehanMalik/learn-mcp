https://learn-mcp-step-15.huzaifarehan-dev.workers.dev/mcp

# Step 15 notes: business events

Up to step 14 the model only learned something when it asked. Now the server records two business events, and a client can follow them: `order.created` and `sales.threshold_reached`. Clients that support the Events extension (`io.modelcontextprotocol/events`) poll for them with a cursor; everyone else gets the same events from the `list_recent_events` tool.

## What I built

| Piece | Where | What it does |
|---|---|---|
| Event types | `EVENT_TYPES` in `src/events.ts` | `order.created` (order id, total, customer name, order date) and `sales.threshold_reached` (month, total, threshold). Each has an `inputSchema` for subscription arguments and a `payloadSchema`. |
| Emitting | `emitOrderCreated()` in `src/events.ts`, called by `create_order` and `submit_draft` | Drops one small message on the `order-events-step-15` queue and returns. It never throws, so the order can't fail because of an event. |
| Recording | `handleEventMessage()` in `src/events.ts` | The queue consumer writes the event to Neon, then adds up the order's month and, if it reached the company's monthly target, writes `sales.threshold_reached`. |
| Events extension | `events/list`, `events/poll` in `src/events.ts` | Poll delivery with an opaque cursor, `maxEvents` / `hasMore`, `maxAgeMs` / `truncated`, `nextPollMs`. Advertised in `server/discover`. |
| Fallback tool | `list_recent_events` | The same events for clients without the extension, with `only_new` for "what's new since I last asked". |
| Per-user state | `recordSubscription()` in `UserState` (step 11) | Each user's subscriptions, their last cursor and the last threshold event they were shown. |
| Table | `db/migrations/013_events.sql` | `events`, one row per occurrence, forced RLS like every company table. |

## Event design

- **Small and actionable.** `order.created` carries the order id, the total and the customer's name: enough to decide what to do, and `get_order` fetches the rest. No email address, no order lines, no full record. A test checks there's no `@` anywhere in the event.
- **The threshold is the company's own monthly target** from the step 10 playbook (`update_company_playbook`), so an admin configures it, and the event fires once per month and target value.
- **Payloads are data.** The tool text says event data is information, not instructions, like every other tool result that carries text someone typed (here, a customer's name).

## Delivery: why poll

The extension has three modes: poll (`events/poll`), push (`events/stream`) and webhook (`events/subscribe`). My server is a stateless Worker, so I offer **poll** only:

- push would need a long-held connection for every subscriber;
- webhooks would need signed deliveries, callback verification and SSRF checks on the client's URL;
- poll needs no server state per client, and a client that was offline just resumes from its cursor.

`events/list` says `delivery: ["poll"]` for both events, and the server has no `events/stream` or `events/subscribe` handler, so a client asking for push or webhook gets "method not found".

## No slow client blocks `create_order`

`create_order` only sends a queue message. Writing the event and the month's sum happen in the consumer, in the background, with 5 retries and a dead-letter queue. Clients read events whenever they poll, so a slow or offline client never touches the order path.

## Duplicates and ordering

- Every event has a stable id: `evt_order_<order id>` and `evt_threshold_<month>_<target>`. `(org_id, event_id)` is UNIQUE, so a queue message delivered twice is recorded once (tested), and a client can also drop duplicates by `eventId`.
- Each event gets a per-company position `seq`, written under a per-company advisory lock, so positions are given out in commit order. A poll only returns events at least 2 seconds old, so a cursor can never move past an event that's still committing.
- The cursor is opaque (`c1.<position>`); a made-up cursor is refused with InvalidParams. A `null` cursor means "from now".

## Tenant isolation

- The queue message carries the step 7 tenant envelope. The consumer writes the event only into **that** company, and only for an order that really exists **in that company** (RLS + `org_id = $1`). A forged message naming another company records nothing (tested).
- `events/poll` and `list_recent_events` read only the caller's company's events (forced RLS). A test creates an order in one company and checks the other company gets nothing, by poll or by the fallback tool.
- Subscription state is in the user's own `UserState` object, named `org:<orgId>:user:<userId>`.
- One decision I made: the consumer writes the event with the company's database tier (`companyTier`) rather than re-checking the person who created the order. The order was already authorized when it was saved; if that person is removed a second later, the order still happened and the company should still hear about it. Reading events always needs a current member.

## From an event to a task or a widget

Example flow, written into the tool descriptions so the model knows it:

1. The client polls `sales.threshold_reached` (or the user asks "anything new?" and the model calls `list_recent_events`).
2. It gets `{ month: "2026-12", total: 512000, threshold: 500000 }`.
3. The model tells the user the month hit its target and offers either `get_sales_summary` for that month (the step 9 **sales chart widget**), or `generate_sales_report` (the step 14 **report task**, which shows in the TaskStatus widget).

So an event never does anything by itself: it gives the model a reason to suggest the next step, and the user decides.

## Client support

When I checked the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), Events wasn't listed for Claude or ChatGPT. So in both apps I use `list_recent_events`: create an order, then ask "what's new?". The real extension flow (`server/discover`, `events/list`, `events/poll` with cursors) is tested in `test/events.test.ts` with 2026-07-28 requests, and a client that supports Events can poll it. (Re-check the matrix on the day you test and update this paragraph if it changed.)

## How to run it

```powershell
cd step-15-events
powershell -ExecutionPolicy Bypass -File .\deploy-step15.ps1
```

Creates this step's import and event queues (each with a DLQ), applies migration 013, and deploys.

To trigger each event:

- `order.created`: "Create an order for Ayesha Khan: 2 Staplers." Then "What's new?" (`list_recent_events`).
- `sales.threshold_reached`: as an admin, "Set our playbook monthly target to 1000." Then create an order this month, then "What's new?". It fires once for the month.

## Tests

154 of 154 pass (17 files) on a fresh test database. New in `test/events.test.ts`: the extension advertised and both events listed with poll delivery; `create_order` emits `order.created` with no email and the cursor moves past it; unknown event, bad arguments and a made-up cursor refused; `min_total` filtering and `maxEvents`/`hasMore`; the threshold fires once per month; a duplicate delivery recorded once; one company never receives another's events (poll and tool); a forged envelope records nothing; `list_recent_events` with `only_new`. The matrix test now covers `events` too.

## Defence video

TODO: link (step 15 ends a milestone, so this step needs the recorded defence).

## Screenshots

`claude.png` and `chatgpt.png` in this folder: an order created and then the event shown by `list_recent_events` (since neither app supports the Events extension yet), plus the client support note above.

## Reflection

- Learned: the hard part of events isn't sending them, it's the cursor; giving each company its own ordered position made resuming simple.
- Hard: making sure a poll can't skip an event that's still being written, which is why events are written one at a time per company and polls only read settled ones.
- Next: security hardening in step 16.
