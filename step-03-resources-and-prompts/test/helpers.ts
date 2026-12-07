import { exports } from "cloudflare:workers";

let nextId = 1;

// Sends one JSON-RPC request over MCP and returns the parsed reply (JSON or SSE response).
export async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await exports.default.fetch("http://x/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as { result?: any; error?: { code: number; message: string } };
}

// Calls one tool over MCP and returns the tool result.
export async function callTool(name: string, args: Record<string, unknown> = {}) {
  const msg = await rpc("tools/call", { name, arguments: args });
  return msg.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any;
  };
}
