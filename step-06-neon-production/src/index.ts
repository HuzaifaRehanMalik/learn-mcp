// Better Auth first: its bundle initializes zod before the MCP SDK reads it at load time (bundling-order quirk).
import { createAuth, ORG_CLAIM, type Auth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { buildServer, type Identity } from "./sales";
import { consentPage, selectCompanyPage, signInPage } from "./pages";

// One auth instance per Worker isolate (env never changes inside an isolate).
let auth: Auth | undefined;
let protectedMcp: ((req: Request) => Promise<Response>) | undefined;

const forbidden = (message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, { status: 403 });

// The signed-in user's role in the company stamped in their token, read fresh from D1 on every request.
export async function lookupRole(env: Env, userId: string, orgId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

// Runs one MCP request as `who`. Exported so tests can call the tools without a browser sign-in.
// The handler is built per call (it is a thin wrapper), so a test can run the same tools against another env.
export function serveMcp(env: Env, request: Request, who: Identity, token = "", clientId = "test") {
  const handler = createMcpHandler((ctx) => buildServer(env, ctx.authInfo!.extra as Identity));
  return handler.fetch(request, { authInfo: { token, clientId, scopes: [], extra: who } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    auth ??= createAuth(env);
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      protectedMcp ??= requireMcpAuth(
        auth,
        async (req, claims) => {
          // requireMcpAuth already checked signature, issuer, audience (= this /mcp) and expiry.
          const userId = String(claims.sub ?? "");
          const orgId = String(claims[ORG_CLAIM] ?? "");
          if (!userId || !orgId) return forbidden("Token has no user or company. Reconnect the server.");
          const role = await lookupRole(env, userId, orgId);
          if (!role) return forbidden("You are no longer a member of this company. Reconnect and pick another company.");
          const token = req.headers.get("Authorization")?.split(" ")[1] ?? "";
          return serveMcp(env, req, { userId, orgId, role }, token, String(claims.azp ?? ""));
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp`, challengeScopes: ["sales"] },
      );
      return protectedMcp(request);
    }

    // Better Auth: sign-in API, OAuth endpoints and the discovery documents clients read after a 401.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);

    if (request.method === "GET") {
      if (pathname === "/sign-in") return signInPage();
      if (pathname === "/consent") return consentPage(auth, request);
      if (pathname === "/select-company") return selectCompanyPage(auth, request);
      if (pathname === "/") return new Response("Sales MCP server (step 06). Connect it at /mcp from Claude or ChatGPT.\n");
    }
    return new Response("Not found", { status: 404 });
  },
};
