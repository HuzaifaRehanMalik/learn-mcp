import { exports } from "cloudflare:workers";

let nextId = 1;

// Calls one tool over MCP and returns the tool result (JSON or SSE response).
export async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await exports.default.fetch("http://x/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  const msg = JSON.parse(data ? data.slice("data: ".length) : text);
  return msg.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any;
  };
}
