// DELIBERATELY BAD design, for README prompt 6. Not registered in index.ts.
// Compare with create_note / get_note / delete_note in index.ts (see COMPARISON.md).
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer, env: Env) {
  server.registerTool(
    "data", // vague name: no user word like "note" to match on
    {
      // no description, no title, no annotations
      inputSchema: z.object({
        op: z.string(), // free text instead of a separate tool per action
        x: z.any(), // anything goes: no limits, no .describe()
      }),
    },
    async ({ op, x }) => {
      if (op === "add") await env.NOTES.put(`note:${Date.now()}`, String(x));
      if (op === "del") await env.NOTES.delete(`note:${x}`);
      if (op === "get") return { content: [{ type: "text", text: String(await env.NOTES.get(`note:${x}`)) }] };
      return { content: [{ type: "text", text: "ok" }] }; // no id, no hint, "ok" even for a typo in op
    },
  );
}
