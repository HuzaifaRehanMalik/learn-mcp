import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

function callGreet(name: string, id: number) {
  return exports.default.fetch("http://x/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "greet", arguments: { name } } }),
  }).then((r) => r.text());
}

it("20 concurrent greets each get their own name", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `user${i}`);

  // Fire all 20 at the same time and wait for every reply
  const replies = await Promise.all(names.map((name, i) => callGreet(name, i + 1)));

  // Each reply must contain its OWN name
  replies.forEach((reply, i) => {
    expect(reply).toContain(`Hello, ${names[i]}!`);
  });
});