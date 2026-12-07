# Step 03 notes: Resources and Prompts

Live MCP URL: https://learn-mcp-step-03.huzaifarehan-dev.workers.dev/mcp

## What this server offers

The step 2 notes server, now reachable three ways:

| Feature | Primitive | Who picks it | Why |
|---|---|---|---|
| `create_note` | Tool | The model | It changes data (a side effect), so it has to be a tool. |
| `delete_note` | Tool | The model | Side effect, destructive. Tool with `destructiveHint`. |
| `list_notes` | Tool | The model | The model needs to find notes on its own while it works. |
| `get_note` | Tool | The model | Same data as the resource, kept as a tool because some clients don't show resources yet. |
| `note://{id}` | Resource (template) | The app or the user | A note is fixed data at an address that a person attaches on purpose. |
| `summarize_notes` (optional `tag`) | Prompt | The user | A repeated task a person starts from a menu or slash command. |

**Anything that should move?** `get_note` and the `note://{id}` resource overlap on purpose: the resource gives the user control, and the tool keeps the data reachable in clients that hide resources (practice Q7). I would keep both. `summarize_notes` is a good candidate to move into a skill in step 10.

## Resources and the list-changed notification

- `resources/templates/list` shows `note://{id}`; `resources/list` lists every note as `note://<uuid>` with its title; `resources/read` returns the title, created date and body as plain text. An unknown id answers "resource not found".
- `create_note` and `delete_note` call `handler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed`.
- **Why it only reaches clients on the same handler.** The server is stateless: each request gets a fresh `McpServer`. The notification goes through an in-memory event bus that lives inside the handler object, and the handler lives in one Worker isolate. Only `subscriptions/listen` streams that are open on that same handler, in that same isolate, hear it. A client connected to another isolate (another Cloudflare location, or after the isolate restarts) hears nothing.
- **Why that is fine for this step.** The notification is only a hint to re-fetch the list. A client that misses it still sees the new note the next time it calls `resources/list` (our list results have `ttlMs: 0`, so nothing is cached). Delivering it everywhere needs shared state, such as a Durable Object (step 11).

### Watch the notification arrive (two terminals)

Terminal 1, start the server:

```powershell
npm run dev
```

Terminal 2, hold a listen stream open (it prints the acknowledgement, then waits):

```powershell
curl.exe -N http://localhost:8787/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" --data-binary "@demo/listen.json"
```

Terminal 3, create a note while the stream is open:

```powershell
curl.exe http://localhost:8787/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" --data-binary "@demo/create.json"
```

Terminal 2 then prints `notifications/resources/list_changed`. (Checked with `wrangler dev` on 2026-12-07.)

## Why MCP prompts are rarely used, and how a skill differs

Prompts are still in the 2026-07-28 spec, but few clients show them well and few servers ship them. A prompt is **picked by the user** from a menu, **loads only when they pick it**, and depends on each client building a menu for it, so it often goes unseen. A skill served over MCP (step 10, a `skill://` resource) is **picked by the model** when the task needs it, **loads on demand** at that moment, and works in any client that can read resources or call tools, so the same know-how reaches more clients without the user having to remember a command.

## How to test in each client

- **claude.ai / Claude Desktop:** add the `/mcp` URL as a custom connector. In a chat, click **+**, choose the connector, and attach a note (each note shows by its title). The `summarize_notes` prompt appears in the same menu; pick it and fill in the optional tag.
- **ChatGPT:** add it as a custom MCP connector (developer mode). Record here what ChatGPT shows: tools work; resources and prompts may not appear in the UI yet.
- **MCP Inspector**, for any client that hides them: `npx @modelcontextprotocol/inspector`, transport Streamable HTTP, paste the `/mcp` URL, then open the **Resources** tab (list, then read a `note://` item) and the **Prompts** tab (get `summarize_notes` with a tag).

## Run, test, deploy

```powershell
npm install
npm run typecheck
npm test
npm run deploy
```

Tests (8) go through MCP like a client: create a note, find it in `resources/list`, read it with `resources/read`, see it gone after delete, unknown id gives an error, and `prompts/get` fills in the tag.

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

## Reflection

- What I learned: tools, resources and prompts are different because of who picks them. The model picks tools, the app or the user picks resources, and the user picks prompts.
- What was hard and how I got past it: my first deploy failed because I had not replaced the KV id placeholder in wrangler.jsonc. The error message showed what was wrong, so I created the KV namespace, pasted its id and deployed again.
- What I will learn next on my own: Durable Objects, so the list-changed notification can reach clients on every isolate (step 11), and skills served over MCP (step 10).
