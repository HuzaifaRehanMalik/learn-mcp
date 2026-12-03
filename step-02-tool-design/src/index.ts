import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

type Note = { id: string; title: string; body: string; createdAt: string };

// A recoverable error: the model reads the text and knows what to do next.
function fail(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const noteId = z
  .string()
  .min(1)
  .max(100)
  .describe("The note id, as returned by list_notes or create_note");

function buildServer(env: Env) {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  async function readNote(id: string): Promise<Note | null> {
    const raw = await env.NOTES.get(`note:${id}`);
    return raw === null ? null : (JSON.parse(raw) as Note);
  }

  // Tool 1: create_note
  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Save a new sales note, such as a call summary or a follow-up reminder for a customer. Returns the new note's id. To see notes that already exist, use list_notes.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        title: z.string().trim().min(1).max(100).describe("Short title, like 'Call with Ali at Karachi Foods'"),
        body: z.string().trim().min(1).max(2000).describe("The full note text, up to 2000 characters"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), createdAt: z.string() }),
    },
    async ({ title, body }) => {
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.NOTES.put(`note:${id}`, JSON.stringify({ id, title, body, createdAt }));
      } catch {
        return fail("Could not save the note because storage is busy. Wait a moment and call create_note again.");
      }
      return {
        content: [{ type: "text", text: `Saved note "${title}" with id ${id}` }],
        structuredContent: { id, title, createdAt },
      };
    },
  );

  // Tool 2: list_notes
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the saved sales notes, newest first. Returns each note's id, title and created date, not the full text. Use get_note to read one note in full.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string(), createdAt: z.string() })),
      }),
    },
    async () => {
      try {
        // shortcut: KV list returns at most 1000 keys per call, fine for a notes demo; page with cursor if notes grow
        const { keys } = await env.NOTES.list({ prefix: "note:" });
        const found = await Promise.all(keys.map((k) => readNote(k.name.slice("note:".length))));
        const notes = found
          .filter((n): n is Note => n !== null) // a note deleted mid-list is skipped, not a crash
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(({ id, title, createdAt }) => ({ id, title, createdAt }));
        const text =
          notes.length === 0
            ? "No notes yet. Use create_note to add one."
            : `${notes.length} note(s):\n` + notes.map((n) => `- ${n.id}: ${n.title}`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { notes } };
      } catch {
        return fail("Could not read the notes because storage is busy. Wait a moment and call list_notes again.");
      }
    },
  );

  // Tool 3: get_note
  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Read one saved sales note in full by its id. Returns the title, the full text and the created date. If you don't know the id, call list_notes first.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), title: z.string(), body: z.string(), createdAt: z.string() }),
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(id);
      } catch {
        return fail("Could not read the note because storage is busy. Wait a moment and call get_note again.");
      }
      if (note === null) return fail(`No note has the id "${id}". Call list_notes to see the valid ids.`);
      return {
        content: [{ type: "text", text: `${note.title} (${note.createdAt})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );

  // Tool 4: delete_note
  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one saved sales note by its id. This cannot be undone. If you don't know the id, call list_notes first.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), title: z.string(), deleted: z.boolean() }),
    },
    async ({ id }) => {
      try {
        const note = await readNote(id);
        if (note === null) return fail(`No note has the id "${id}". Call list_notes to see the valid ids.`);
        await env.NOTES.delete(`note:${id}`);
        return {
          content: [{ type: "text", text: `Deleted note "${note.title}".` }],
          structuredContent: { id, title: note.title, deleted: true },
        };
      } catch {
        return fail("Could not delete the note because storage is busy. Wait a moment and call delete_note again.");
      }
    },
  );

  return server;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // A new server per request: nothing is kept in memory between calls (stateless).
    return createMcpHandler(() => buildServer(env))(request, env, ctx);
  },
};
