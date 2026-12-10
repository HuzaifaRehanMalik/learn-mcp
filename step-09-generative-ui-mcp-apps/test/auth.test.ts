import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { callTool } from "./helpers";
import type { Caller as Identity } from "../src/index";

const bob: Identity = { userId: "bob", orgId: "acme", role: "member" };
const aliceAtAcme: Identity = { userId: "alice", orgId: "acme", role: "admin" };

it("answers /mcp without a token with 401 and the discovery pointer", async () => {
  const res = await exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(res.status).toBe(401);
  expect(res.headers.get("WWW-Authenticate")).toContain('resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"');
});

it("rejects a forged token", async () => {
  const res = await exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJhbGljZSJ9." },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(res.status).toBe(401);
});

it("publishes protected-resource metadata that points at our auth server", async () => {
  const res = await exports.default.fetch("http://localhost:8787/.well-known/oauth-protected-resource/mcp");
  const meta = (await res.json()) as { resource: string; authorization_servers: string[] };
  expect(meta.resource).toBe("http://localhost:8787/mcp");
  expect(meta.authorization_servers).toEqual(["http://localhost:8787/api/auth"]);
});

it("list_company_members is admin only", async () => {
  // Seed a company with an admin and a member, the way Better Auth stores them.
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('alice','Alice','alice@acme.test',1,?,?)`).bind(now, now),
    env.DB.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('bob','Bob','bob@acme.test',1,?,?)`).bind(now, now),
    env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES ('acme','Acme','acme',?)`).bind(now),
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m1','acme','alice','admin',?)`).bind(now),
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m2','acme','bob','member',?)`).bind(now),
  ]);

  const asMember = await callTool("list_company_members", {}, bob);
  expect(asMember.isError).toBe(true);
  expect(asMember.content[0].text).toContain("403");

  const asAdmin = await callTool("list_company_members", {}, aliceAtAcme);
  expect(asAdmin.isError).toBeFalsy();
  expect(asAdmin.structuredContent.members).toEqual([
    { name: "Alice", email: "alice@acme.test", role: "admin" },
    { name: "Bob", email: "bob@acme.test", role: "member" },
  ]);
});
