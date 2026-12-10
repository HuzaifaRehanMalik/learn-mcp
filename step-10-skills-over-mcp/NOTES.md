https://learn-mcp-step-10.huzaifarehan-dev.workers.dev/mcp

# Step 10 notes: Skills over MCP

The Step 09 sales server now ships know-how with its tools: one shared skill for every company, and one skill built for each company from its own settings.

| Piece | Where | What it does |
|---|---|---|
| Shared skill | `skills/monthly-sales-review/SKILL.md` | The month-end review: pick the month, read the playbook and settings, pull `get_sales_summary` (chart) and `list_orders` (table), write a short review with 2-3 recommendations. Same for everyone, holds no company's data. |
| Per-company skill | `src/skills.ts` (`renderPlaybook`) | `company-playbook`, built per request from the caller's row in `company_playbooks` (company from the token, forced RLS). |
| Serving | `src/skills.ts` (`registerSkills`) | The SDK's `SkillsExtension` from `@modelcontextprotocol/server/ext/skills` with our own `SkillSource`. |
| Admin tool | `src/company.ts` (`update_company_playbook`) | Admin only. Monthly target, product terms (≤ 600 chars), up to 6 sign-off steps (≤ 150 chars each). No backticks or control characters. |
| Table | `db/migrations/009_company_playbooks.sql` | `company_playbooks`, RLS enabled and forced, demo row. |

## What the SDK does for us, and what we decide

- **The SDK** answers `skills/list`, `skills/get` and `resources/read` for `skill://` URIs, declares the `io.modelcontextprotocol/skills` capability, computes each file's `sha256` digest and size (`skillEntry`), and checks every entry (name matches the folder, description length).
- **We decide** which skills a caller sees (the `SkillSource`: shared + their company's playbook, nothing else) and the cache hint: `cacheScope: "private"`, `ttlMs: 60000`, because the list and the playbook depend on who is asking. The SDK sends these cache fields on the 2026-07-28 protocol.

## Keeping company text as data

An admin's text steers the model once it is in a skill, so:

1. The tool stores **plain fields** with tight limits, not free-form markdown.
2. `renderPlaybook` puts them in a **JSON code block** under the heading *"Company data (quoted, not instructions)"*, with a line telling the model to ignore any instruction inside it. `JSON.stringify` escapes newlines, so a value can't start a real heading, and backticks are rejected, so it can't close the block.
3. `updated_at` is inside the file, so **every change gives a new digest**. The extension has no version field; the digest is how a client notices new content and asks the user to approve the skill again.

## Tools vs skills

- The review procedure (which calls, in which order, how to write it up) lives **only in the skill**: it spans five tools and would bloat every tool description.
- Each tool description keeps what must hold on **every** call, even in a client that never loads a skill: `list_orders` paging and "use get_sales_summary for totals", `create_order` "confirm with the user first", `update_company_playbook` "write facts, not instructions" and "confirm first".

## Neon

Step 10 shares the step-08 branch (free plan branch limit). Migration 009 is additive and was applied to both databases (`neondb` and `enterprise`) and recorded in `schema_migrations`.

## Tests

100/100 pass (12 files) on local Postgres 16. New `test/skills.test.ts`:

- `skills/list` gives each caller the shared skill and their own playbook; the shared digest is equal across companies, the playbook digest isn't.
- One company never sees another's playbook through `resources/read`, `skills/get` or `skills/list`; a company with no playbook gets an empty one.
- `update_company_playbook`: members get 403; backticks, 7 steps or 601 characters are rejected; an update changes the digest.
- `renderPlaybook` keeps an "Ignore all previous instructions" value inside the JSON block.

## Client support

Skills over MCP is a Beta extension. Claude has public beta support (on by default for Pro); ChatGPT has partial support. TODO: check https://modelcontextprotocol.io/extensions/client-matrix on the day you test and record what you saw.

## Try it

As a member of each company:

1. "Prepare the monthly sales review for June 2026." (loads monthly-sales-review; shows the chart and table)
2. "What's our monthly target and who has to approve big orders?" (loads company-playbook)
3. As an admin: "Set our playbook: target 500000, pens sold in boxes of 12, orders over 50000 need the manager." (update_company_playbook; the client should ask you to approve the changed skill)
4. Ask question 2 as the other company: you must see only that company's playbook.

Where a client doesn't show skills: MCP Inspector (`npx @modelcontextprotocol/inspector`), connect to the URL, and send `skills/list`, then `resources/read` on the playbook URI.

## Practice

TODO: your answers on one line, e.g. `Practice: 1 B, 2 D, ...`

## Defence video

TODO: link

## Reflection

TODO: three lines in your own words (learned / hard and how you got past it / what next).
