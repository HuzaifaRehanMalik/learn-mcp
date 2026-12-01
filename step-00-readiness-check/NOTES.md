# Step 00 — Readiness Check Notes

My notes for Step 00 of [panaversity/learn-mcp](https://github.com/panaversity/learn-mcp), on my way to becoming a Forward Deployed Engineer.

## My tools

| Tool     | Version  |
|----------|----------|
| Node.js  | 24.18.0  |
| npm      | 11.18.0  |
| Git      | 2.54.0   |
| Wrangler | 4.169.1  |

## Checks

| Check | Passed? | What I read |
|-------|---------|-------------|
| 1. Git / GitHub | ⏳ Pending: commit, tag and push in GitHub Desktop | — |
| 2. Terminal | ✅ Passed | — |
| 3. TypeScript | ✅ Passed (with a hint) | Reviewing 14.4 and 14.8 (async/await, Promises) |
| 4. HTTP / JSON | ✅ Passed | — |
| 5. SQL | ✅ Passed | — |
| 6. Secrets | ✅ Passed on second try | 14.7, 17.8, F0, F6 |
| 7. Claude project | ✅ Passed | Set up my project, confirmed tools, learned the remote-HTTP deployment answer and the "never commit" rules |

## What I learned

- **Secrets:** My first answer was `.env`, which is wrong for Cloudflare Workers. Locally, secrets go in `.dev.vars` (git-ignored). In production, use `wrangler secret put`. If a key leaks, rotate it first.
- **TypeScript:** I passed, but my async/await and Promises basics need more practice, so I'm re-reading 14.4 and 14.8.
- **How I'm learning:** I write the core protocol and first servers by hand. AI is my tutor and reviewer, not my autopilot.
