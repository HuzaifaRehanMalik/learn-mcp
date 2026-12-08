import { env } from "cloudflare:workers";
import { serveMcp } from "../src/index";
import type { Identity } from "../src/sales";

let nextId = 1;

// The default caller: an admin of the "demo" company, which the migrations fill with sample sales. Tests that need someone else pass their own identity.
export const alice: Identity = { userId: "alice", orgId: "demo", role: "admin" };

// Sends one JSON-RPC request over MCP as `who` (token checks are tested separately in auth.test.ts).
export async function rpc(method: string, params: Record<string, unknown> = {}, who: Identity = alice) {
  const req = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: { Host: "localhost:8787", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const res = await serveMcp(env, req, who);
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as { result?: any; error?: { code: number; message: string } };
}

// Calls one tool over MCP as `who` and returns the tool result.
export async function callTool(name: string, args: Record<string, unknown> = {}, who: Identity = alice) {
  const msg = await rpc("tools/call", { name, arguments: args }, who);
  return msg.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any;
  };
}
