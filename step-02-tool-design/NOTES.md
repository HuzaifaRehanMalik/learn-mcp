# Step 02 notes: Designing good tools

**Live MCP URL:** https://learn-mcp-step-02.huzaifarehan-dev.workers.dev/mcp

## What this server does
A notes toolset for Stockroom's sales reps, stored in Cloudflare Workers KV (binding `NOTES`, namespace `learn-mcp-step-02-notes`):

| Tool | What it does | Annotations |
|---|---|---|
| `create_note` | Save a note (title 1 to 100 chars, body 1 to 2000) and return its id | write |
| `list_notes` | List notes (id, title, date), newest first | `readOnlyHint` |
| `get_note` | Read one note in full by id | `readOnlyHint` |
| `delete_note` | Delete one note by id, cannot be undone | `destructiveHint` |

Every tool returns a short text summary plus `structuredContent`, and a clear `isError` message (with the next step) when a note is not found or storage fails.

## Run, test, deploy
| What | Command |
|---|---|
| Install | `npm install` (then `npm install-scripts approve workerd esbuild` and `npm rebuild workerd esbuild` on a fresh clone) |
| Type check | `npx tsc --noEmit` |
| Test | `npm test` (full create/list/get/delete flow, not-found error, bad input, 20 concurrent creates) |
| Local server | `npm run dev` |
| Deploy | `npx wrangler deploy` |

## Bad vs good design
See `COMPARISON.md` and `src/bad-tool.ts`.

## Why KV and not memory
Cloudflare runs many copies of the Worker. A note kept in one copy's memory is missing in the others and lost on restart. KV is shared by every copy. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## Gotchas I hit
- `git pull upstream main` failed: the clone had no `upstream` remote. Fixed with `git remote add upstream https://github.com/panaversity/learn-mcp.git`.
- Tests crashed with "Worker exited unexpectedly": npm's allow-scripts had blocked the `workerd` install script in the new folder. Fixed with `npm install-scripts approve workerd esbuild` and `npm rebuild workerd esbuild`.

## Checklist
- [ ] Deployed and `/mcp` URL works
- [ ] Works in Claude (`claude.png`)
- [ ] Works in ChatGPT (`chatgpt.png`)
- [ ] Tagged `step-02-done` and pushed
- [ ] Form response updated

## Reflection
- **What I learned:** The model never reads my code, only the tool names, descriptions and schemas, so good tool design is the real interface of an MCP server, and data must live in KV, not in the Worker's memory.
- **What was hard and how I got past it:** My new folder's tests crashed because npm had blocked the workerd install script, and I fixed it with `npm install-scripts approve`. Getting `structuredContent` to match `outputSchema` also took a few tries.
- **What I will learn next on my own:** How Claude and ChatGPT use annotations to ask before risky actions, and how to page through KV lists when there are many notes.
