import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function buildServer() {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  // Tool 1: greet
  server.registerTool(
    "greet",
    {
      description: "Say hello to a person by name",
      inputSchema: z.object({ name: z.string().describe("The person's name") }),
    },
    async ({ name }) => {
      return { content: [{ type: "text", text: `Hello, ${name}!` }] };
    },
  );

  // Tool 2: get_time
  server.registerTool(
    "get_time",
    {
      description: "Get the current time, optionally in a given timezone",
      inputSchema: z.object({
        timezone: z.string().optional().describe("IANA timezone like Asia/Karachi"),
      }),
    },
    async ({ timezone }) => {
      try {
        const now = new Date().toLocaleString("en-US", { timeZone: timezone });
        return { content: [{ type: "text", text: `Current time: ${now}` }] };
      } catch {
        return { isError: true, content: [{ type: "text", text: `Unknown timezone: ${timezone}` }] };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(buildServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handler(request, env, ctx);
  },
};