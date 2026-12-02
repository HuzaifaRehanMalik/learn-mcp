**Live MCP URL:** https://learn-mcp-step-01.huzaifarehan-dev.workers.dev/mcp

# Step 01 notes: Hello World remote MCP server

A stateless MCP server on Cloudflare Workers (Worker name `learn-mcp-step-01`) with two tools:

- `greet` takes a required `name` and replies `Hello, <name>!`
- `get_time` takes an optional IANA `timezone` (like `Asia/Karachi`). A bad timezone is caught and returned with `isError: true` instead of crashing.

`src/index.ts` builds a **fresh `McpServer` for every request** through `createMcpHandler(buildServer)`.

## How to run, test and deploy

Run these from `step-01-hello-world/` (first time: `npm install`).

| What | Command | Notes |
|---|---|---|
| Run locally | `npm run dev` | Serves `http://127.0.0.1:8787/mcp` |
| Type check | `npm run typecheck` | Runs `wrangler types` then `tsc` |
| Test | `npm test` | Vitest concurrency test (`test/concurrency.test.ts`) |
| Deploy | `npm run deploy` | Needs `npx wrangler login` once per PC |

**Check it locally**

- Opening `/mcp` in a browser (GET) returns **405**. That is expected, MCP uses POST.
- List the tools from PowerShell:

  ```powershell
  Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/mcp `
    -Headers @{ Accept = "application/json, text/event-stream" } `
    -ContentType "application/json" `
    -Body '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```

- Or use the MCP Inspector: `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, URL `http://127.0.0.1:8787/mcp`.

## My progress (Dec 1-2, 2026)

**Setup**
- Wrote `package.json` (`"type": "module"`, scripts `dev`, `deploy`, `typecheck`, `test`), `wrangler.jsonc`, `tsconfig.json`, and generated types with `wrangler types`.
- Laptop: `wrangler types` crashed with an access violation. Fixed by installing the latest Microsoft Visual C++ Redistributable.
- Office PC: set up with `git pull`, `npm install`, `wrangler login`.

**Server**
- Wrote both tools in `src/index.ts` with Zod input schemas and clear descriptions.

**Local testing**
- `npm run dev`, checked GET `/mcp` gives 405, listed tools with `Invoke-RestMethod`, connected the MCP Inspector.

**Concurrency test**
- `test/concurrency.test.ts` fires 20 `greet` calls at the same time with `Promise.all` and checks each reply has its own name. It passes.
- Gotcha: `@cloudflare/vitest-pool-workers` was renamed to `@cloudflare/vitest-plugin`. `vitest.config.ts` uses `cloudflareTest()`, and the test imports `exports` from `cloudflare:workers`.

**Why a fresh server per request?**
If one `McpServer` were shared at module level, concurrent requests would share its state, so user 1 could get user 2's data or reply. Creating a new server per request keeps every request isolated. Anything that must persist belongs in a store (KV, D1), never in memory.

**Deploy**
- Deployed with `npm run deploy` to the URL at the top.

## Checklist (all done ✅)

- [x] Verify the live URL with a real `tools/call` (Claude called `greet` and `get_time`; `Mars/Base` returned the clean `isError` reply)
- [x] Connect in claude.ai or Claude Desktop and call `greet`
- [x] Save `claude.png` (claude.ai chat showing "Used hello world server" with `greet` and `get_time`)
- [x] Connect in ChatGPT (custom MCP server), call `greet` and `get_time`, save `chatgpt.png`
- [x] Fill in the three reflection lines below
- [x] Commit, tag `step-01-done`, push
- [x] Submit the form (fork URL, last step, live URL)

## Reflection (in my own words)

- **What I learned:** This was a big moment for me. I built and deployed my first remote MCP server on Cloudflare, and I finally understood why every request gets its own fresh `McpServer`: so one user's data never leaks into another user's reply.
- **What was hard and how I got past it:** On Windows, `wrangler types` kept crashing until I installed the latest VC++ Redistributable. The Vitest package had been renamed, so I had to switch to `@cloudflare/vitest-plugin`. And the 405 on GET confused me until I learned MCP only talks over POST.
- **What I'll learn next on my own:** Using Claude as my mentor made this a great experience. Next I want to finish the hackathon and keep going step by step through the bootcamp.
