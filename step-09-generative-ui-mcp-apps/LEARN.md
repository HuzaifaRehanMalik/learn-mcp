# LEARN.md: Step 09, Generative UI with MCP Apps (your study note)

Each section first says **what the README says** (with its section name), then **explains it simply**, then **points to the code**.

---

## 0. The big picture in one paragraph

**README ("Why this step matters"):** *"Text is a poor interface for data. MCP Apps is the open standard for interactive UI in MCP: the server ships an HTML/JS app as a `ui://` resource, and the host renders it in a sandboxed frame."*

**Simply:** until now every answer was text. Now three tools come with a **screen**: an orders table, a sales chart and an order form. The server doesn't build a website. It hands Claude or ChatGPT a small HTML page, and the chat app shows it inside the conversation. One standard (`@modelcontextprotocol/ext-apps`), so the same widget works in both.

---

## 1. How MCP Apps works (Outline 1)

**README ("Key concepts"):** *"UI resources (`ui://`): HTML/JS bundles that the server registers and the host renders. Tool to UI linkage: How a tool tells the host which UI to show with its result."*

**Simply, in four moves:**

1. The server registers a **resource** at `ui://sales/orders-table-v1.html` with the mime type `text/html;profile=mcp-app`. That mime type says "render me, don't print me".
2. The tool `list_orders` carries `_meta.ui.resourceUri = "ui://sales/orders-table-v1.html"`.
3. When the model calls `list_orders`, the host sees the pointer, reads the resource, and opens it in a **sandboxed iframe**.
4. The host passes the tool's **input** and **result** into the iframe. The widget draws them.

```
model ─ calls list_orders ─> server ─ returns rows (text + structuredContent)
host  ─ sees _meta.ui ─> reads ui:// resource ─> iframe ─> ontoolresult(rows) ─> table
```

**In your code:** `src/widgets.ts` (resources), `src/sales.ts` (`registerAppTool(..., _meta: { ui: { resourceUri } })`).

`registerAppTool` is tiny: it copies the URI into both the new key (`ui.resourceUri`) and the older flat key (`ui/resourceUri`), so older hosts understand it too.

---

## 2. React and a bundler for widgets (Outline 2)

**README (Build prompt 3):** *"Set up a React widget build that outputs self-contained bundles the server can serve as ui:// resources."*

**Simply:** the iframe has a strict **Content Security Policy**: it can't load scripts from a CDN or your server. So each widget must be **one HTML file with everything inside**.

- `ui/*.tsx` are normal React components.
- `scripts/build-widgets.mjs` runs **Vite** with `vite-plugin-singlefile`, which inlines all JS and CSS into the HTML.
- It then writes `src/widgets.generated.ts` (`WIDGET_HTML = { "orders-table": "<!doctype html>..." }`), which the Worker imports like any module. That file is generated, so it's git-ignored and rebuilt before test, typecheck and deploy.
- The build **fails** if a widget still loads an outside file, or grows past 600 KB.
- `ui/tsconfig.json` gives the widgets **browser** types (DOM); the Worker keeps **Workers** types. Two worlds, two configs.

---

## 3. Registering a UI resource (Outline 3)

**Simply:** `registerAppResource(server, name, uri, config, read)` from `@modelcontextprotocol/ext-apps/server`. Our resource also says:

- `_meta.ui.csp: { connectDomains: [], resourceDomains: [] }`: no outside network at all. The widget gets data only through the host.
- `prefersBorder: true`: the host draws a card border around it.

**Version in the URI (`-v1`)**: hosts cache UI resources aggressively. If you change a widget, change the URI, or users keep seeing the old one.

---

## 4. Linking tools to widgets (Outline 4)

**README (Build prompt 4):** *"Build an OrdersTable widget and link it to list_orders ... Follow the skill's guidance on payload size and theming."*

**In your code:**

| Tool | Widget |
|---|---|
| `list_orders` | OrdersTable |
| `get_sales_summary` | SalesChart (plain SVG bars, no chart library) |
| `open_order_form` (new) | OrderForm |

- **Payload size:** the tool result goes into the model's context **and** the widget. So results stay small: 50 orders per page, 50 groups, 200 form choices.
- **Theming:** `useHostStyles(app, ...)` turns the host's theme into CSS variables (`--color-text-primary`, `--font-sans`, ...). `ui/styles.css` uses them with fallbacks, so dark mode just works.
- **Text behind every screen** (book 20.9): each tool still returns a full **text** answer. Hosts without MCP Apps show the text; the model can keep reasoning without waiting.

---

## 5. Two-way communication (Outline 5)

**README ("Key concepts"):** *"Widget to host messaging: Widgets can call tools and send messages back through the host."*

**Simply:** the widget is not passive. Through the `App` object (`useApp` in React):

| Call | Direction | Used where |
|---|---|---|
| `app.ontoolinput` / `app.ontoolresult` | host → widget | all three widgets get their data |
| `app.callServerTool({ name, arguments })` | widget → server (via host) | Show more, regroup, **create_order** from the form |
| `app.updateModelContext({...})` | widget → model, silently | the form tells the model "order SO-1250 was created" |
| `app.sendMessage({...})` | widget → chat, visibly | not used (it would start a new model turn) |

**Security point:** `callServerTool` goes through the **same `/mcp` endpoint with the same token**. So the server re-checks the company (token + D1 membership + `forTenant` + forced RLS) on every widget call. The widget is just a nicer input; it can't do anything the user couldn't already do by asking the model. That is the submission line *"every tool a widget calls re-checks the caller's company"*.

---

## 6. Letting the model choose the widget (Outline 6)

**README (Build prompt 6):** *"Improve the tool and widget descriptions so the model picks the table, chart or form based on what the user asks."*

**Simply:** the model only sees **tool descriptions**. So they now say what the user will *see*:

- `list_orders`: "Show the company's orders as an interactive table ... when the user wants to SEE or browse individual orders".
- `get_sales_summary`: "Show ... as a bar chart ... for trends, rankings and chart/graph requests".
- `open_order_form`: "Open an interactive form ... when the user wants to place an order but hasn't given every detail. If they gave everything, call create_order directly."

That last sentence matters: a form for a fully specified order is friction.

**Book 20.10, three kinds of screens:** *fixed* (this step: the model picks one of three ready widgets), *from approved parts* (step 19), *open* (the model writes HTML: out of scope, hard to keep safe).

---

## 7. Portability checklist (Outline 7)

**README ("Why this technology"):** *"Client-specific APIs such as ChatGPT-only `window.openai` calls (we avoid them to stay portable)."*

**Rules we followed:**

- Only `@modelcontextprotocol/ext-apps` (no `window.openai`, nothing Claude-only).
- No outside network, no popups (`window.open` is blocked; `app.openLink` would be the way).
- Theme from host variables, with fallbacks.
- `autoResize: true` so the iframe height follows the content.
- Every widget handles **loading**, **error** (red message, `role="alert"`) and **empty** states.
- Keyboard: real `<button>`, `<select>`, `<input>` elements with labels and focus rings.

---

## 8. Testing in both clients (Outline 8)

Prompts are in `NOTES.md`. What to look for:

- The table appears; **Show more** adds rows.
- The chart appears; **By product** regroups it.
- The form lists only *your* company's customers; **Create order** returns an order id.
- Switch the chat to dark mode: the widget follows.
- Claude Desktop caches widgets: fully quit and reopen after a change.

---

## Glossary

- **MCP Apps**: the official MCP extension for UI inside the chat.
- **`ui://` resource**: the widget's HTML, served by your server.
- **`_meta.ui.resourceUri`**: the tool's pointer to its widget.
- **Host**: the chat app (Claude, ChatGPT) that renders the widget.
- **Sandboxed iframe**: the walled box the widget runs in; no outside network, no popups.
- **`callServerTool`**: the widget asking the host to call one of your tools.
- **`updateModelContext`**: the widget telling the model something without a chat message.
- **Single-file bundle**: HTML with JS and CSS inlined, because the CSP blocks outside files.

## Self-check

1. What two registrations make a widget appear, and what links them?
2. Why must the bundle be a single file?
3. When the form calls `create_order`, who checks the company, and how?
4. Why does every widget tool still return text?
5. You changed the chart's colours and Claude Desktop still shows the old ones. Why, and what do you change?
6. Which user request should produce the form, and which should call `create_order` directly?
