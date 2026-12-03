# Bad tool vs good tools

`src/bad-tool.ts` has one tool, `data`, that does everything. `src/index.ts` has four tools: `create_note`, `list_notes`, `get_note` and `delete_note`. The bad tool is never registered; it is only here to compare.

| | Bad: `data` | Good: the notes tools |
|---|---|---|
| **Name** | `data` matches no word a user says. Clients that search tools by the user's words (claude.ai does) may never show it to the model. | `create_note`, `list_notes`... use the user's own word, "note". |
| **Description** | None. The model has to guess what it does and what `op` means. | Says what it does, what it returns, and which tool to use instead (for example "call list_notes first"). |
| **Schema** | `op: string`, `x: any`. A typo like `op: "remove"` or an empty note passes. | Separate tools instead of `op`. `title` 1 to 100 characters, `body` 1 to 2000, every field has `.describe()`. Bad input is rejected before the code runs. |
| **Read vs write** | Read and delete in one tool, so the host can't tell a safe call from a dangerous one. | Separate tools with annotations: reads are `readOnlyHint`, `delete_note` is `destructiveHint`, so Claude and ChatGPT ask before deleting. |
| **Output** | `"ok"`, even when nothing happened. No id to use in the next call. | Short text plus `structuredContent` (id, title, date), so the next call has what it needs. |
| **Errors** | A missing note returns the text `"null"`. | `isError` with a next step: "No note has the id ... Call list_notes to see the valid ids." |

**Why the good version is called correctly more often:** the model never reads our code. It only sees names, descriptions and schemas. The good tools give it the user's words to match, a clear rule for when to use each one, limits that stop bad calls early, and errors that say what to do next.
