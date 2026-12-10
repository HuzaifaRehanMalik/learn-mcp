# Step 09 notes: Generative UI with MCP Apps

Live MCP URL: https://learn-mcp-step-09.huzaifarehan-dev.workers.dev/mcp

## What changed from step 8

- Three React widgets in `ui/`, built by `npm run build:widgets` (Vite + `vite-plugin-singlefile`) into one self-contained HTML file each, then served as MCP Apps resources (`src/widgets.ts`, mime type `text/html;profile=mcp-app`).
- Tool to widget links (only the standard `@modelcontextprotocol/ext-apps` API, nothing Claude- or ChatGPT-specific):

| Tool | Widget (`_meta.ui.resourceUri`) | What the widget calls back through the host |
|---|---|---|
| `list_orders` | `ui://sales/orders-table-v1.html` (OrdersTable) | `list_orders` with the same filters + `next_cursor` (Show more) |
| `get_sales_summary` | `ui://sales/sales-chart-v1.html` (SalesChart) | `get_sales_summary` with another `group_by` (By month / product / customer) |
| `open_order_form` (new, read-only) | `ui://sales/order-form-v1.html` (OrderForm) | `create_order` when the user presses Create order, then `updateModelContext` so the model knows |

- Every other tool stays plain text. A widget only where a screen beats text (book 20.2): a table to browse, a chart, a form.
- Neon: step 9 adds no tables, so it shares the step-08 branch (the free plan's branch limit). New Cloudflare resources of its own: D1 `learn-mcp-step-09-auth`, KV `learn-mcp-step-09-cache`, Hyperdrive `learn-mcp-step-09` and `learn-mcp-step-09-enterprise`.

## Decisions

- **Fixed screens (book 20.10).** The model picks one of three fixed widgets and fills it with data. It never writes HTML.
- **Tenant isolation.** A widget has no database access and no network (`csp` has no outside domains). Everything it shows comes from a tool, and every tool call, including the ones the widget makes through `callServerTool`, goes through the same `/mcp` endpoint, the same token check and `forTenant` (company from the token, forced RLS). Tests: `test/widgets.test.ts` (an outsider's `open_order_form` is empty) and the step 6 matrix now includes `open_order_form`.
- **The form doesn't trust itself.** It only offers choices. `create_order` still checks the customer, products, prices and company on the server.
- **Text behind every screen (book 20.9).** Every widget tool still returns a full text answer, so a host without MCP Apps shows the text, and the model can reason without waiting for the widget.
- **Theme.** `useHostStyles` applies the host's CSS variables (colours, fonts, light/dark); `styles.css` uses them with plain fallbacks.
- **Payload.** Tools return at most 50 rows (`list_orders`) or 50 groups; the form gets at most 200 customers and 200 products. Each widget is ~450 KB (React + the ext-apps runtime), checked by the build (fails over 600 KB).
- **Caching.** Hosts cache UI resources, so the widget version is in the URI (`-v1`). Change the widget → bump to `-v2`.

## Tests

91/91 pass (11 files) against local Postgres 16 with pgvector. New: `test/widgets.test.ts` (tool `_meta` links, resources are self-contained MCP Apps HTML, `open_order_form` per company, the callbacks the widgets make). Typecheck covers the Worker (`tsc`) and the widgets (`tsc -p ui`, browser types).

## Prompts that should each pick a different widget

1. "Show me the orders from March 2026." → OrdersTable (press Show more).
2. "Chart our sales by month for 2026." → SalesChart (switch to By product).
3. "I want to place an order." → OrderForm (create one; then ask "what did I just order?").
4. "How much revenue did we make in total?" → plain text from a summary is fine; no widget needed.

## Portability checklist (Claude web, Claude Desktop, ChatGPT)

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Table renders with rows | TODO | TODO | TODO |
| Show more loads the next page | TODO | TODO | TODO |
| Chart renders; regroup buttons work | TODO | TODO | TODO |
| Form lists only my company's customers/products | TODO | TODO | TODO |
| Form creates an order (callServerTool) | TODO | TODO | TODO |
| Dark mode follows the host | TODO | TODO | TODO |
| Error state: a bad filter (from after to) shows the red message | TODO | TODO | TODO |

Known differences to watch: Claude Desktop caches widgets hard (fully quit and reopen after a change); ChatGPT may ask to confirm a tool the widget calls; some hosts don't send all style variables, so the fallbacks show.

## Practice

TODO: your answers on one line, e.g. `Practice: 1 B, 2 D, ...`

## Defence video

TODO: link

## Reflection

TODO: three lines in your own words (learned / hard and how you got past it / what next).
