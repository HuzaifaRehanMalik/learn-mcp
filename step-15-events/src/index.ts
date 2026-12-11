// Better Auth first: its bundle initializes zod before the MCP SDK reads it at load time (bundling-order quirk).
import { getAuth, ORG_CLAIM } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./sales";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage } from "./pages";
import { resolveTenant, type TenantContext } from "./tenant";
import { handleImportQueue } from "./imports";
import { handleEventQueue } from "./events";

// One protected handler per Worker isolate (env never changes inside an isolate).
let protectedMcp: ((req: Request) => Promise<Response>) | undefined;

const forbidden = (message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, { status: 403 });

// Runs one MCP request as `who`. Exported so tests can call the tools without a browser sign-in.
// The handler is built per call (it is a thin wrapper), so a test can run the same tools against another env.
// Tests may leave out tier/dbBinding/requestId: they default to a shared-tier company and a fresh request id.
export type Caller = Pick<TenantContext, "userId" | "orgId" | "role"> & Partial<TenantContext>;
export function serveMcp(env: Env, request: Request, caller: Caller, token = "", clientId = "test") {
  const who: TenantContext = { tier: "shared", dbBinding: null, requestId: crypto.randomUUID(), ...caller };
  const handler = createMcpHandler((ctx) => buildServer(env, ctx.authInfo!.extra as TenantContext));
  return handler.fetch(request, { authInfo: { token, clientId, scopes: [], extra: who } });
}

// Step 11: the Durable Object class must be exported from the Worker's main module for its binding to work.
export { UserState } from "./user-state";
// Step 13: same for the Workflow class.
export { GenerateSalesReport } from "./reports";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const auth = getAuth(env);
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      protectedMcp ??= requireMcpAuth(
        auth,
        async (req, claims) => {
          // requireMcpAuth already checked signature, issuer, audience (= this /mcp) and expiry.
          const userId = String(claims.sub ?? "");
          const orgId = String(claims[ORG_CLAIM] ?? "");
          if (!userId || !orgId) return forbidden("Token has no user or company. Reconnect the server.");
          // THE tenant context for this request: membership, current role and tier, read fresh from D1.
          // A removed member or a demoted admin is caught here on their very next call, even with an unexpired token.
          const tenant = await resolveTenant(env, userId, orgId, req.headers.get("cf-ray") ?? crypto.randomUUID());
          if (!tenant) return forbidden("You are no longer a member of this company. Reconnect and pick another company.");
          const token = req.headers.get("Authorization")?.split(" ")[1] ?? "";
          return serveMcp(env, req, tenant, token, String(claims.azp ?? ""));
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
      if (pathname === "/accept-invitation") return acceptInvitationPage(auth, request);
      if (pathname === "/") return new Response("Sales MCP server (step 15). Connect it at /mcp from Claude or ChatGPT.\n");
    }
    return new Response("Not found", { status: 404 });
  },

  // Step 12: the consumer for order-imports (and its dead-letter queue). Same Worker as /mcp, no HTTP request:
  // the company comes from each message's tenant envelope, re-checked against D1 before anything is written.
  // Step 15: the same handler also consumes the order-events queue (and its DLQ), told apart by queue name.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (batch.queue.startsWith("order-events")) await handleEventQueue(batch, env);
    else await handleImportQueue(batch, env);
  },
};
