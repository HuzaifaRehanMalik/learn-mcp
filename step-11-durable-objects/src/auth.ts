import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

// The access-token claim that carries the company (organization) the user picked when they connected.
export const ORG_CLAIM = "https://learn-mcp.dev/org_id";

// The scopes this server understands. "sales" is what the sales tools need.
export const SCOPES = ["openid", "profile", "email", "offline_access", "sales"];

// CIMD needs a transport that fetches a client's metadata document (e.g. https://claude.ai/oauth/...json) safely.
// shortcut: Workers cannot pin DNS answers, so we rely on Cloudflare's edge never routing to private networks and only
// refuse non-HTTPS, IP-literal and localhost hosts plus all redirects; write a pinned transport if this ever runs on Node.
async function workersMetadataFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const host = url.hostname;
  const ipLiteral = host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  if (url.protocol !== "https:" || ipLiteral || host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`Refusing to fetch client metadata from ${url.origin}`);
  }
  return fetch(url, { ...init, redirect: "manual" });
}

export function createAuth(env: Env) {
  const baseURL = env.BETTER_AUTH_URL; // e.g. https://learn-mcp-step-05.<you>.workers.dev
  const auth = betterAuth({
    baseURL, // where this Worker lives; the issuer becomes `${baseURL}/api/auth`
    secret: env.BETTER_AUTH_SECRET, // signs cookies and the OAuth query; set with `wrangler secret put`
    database: env.DB, // Better Auth talks to D1 directly (users, sessions, orgs, OAuth clients, tokens)
    emailAndPassword: { enabled: true }, // simplest sign-in for a demo; passwords are hashed with scrypt
    disabledPaths: ["/token"], // the JWT plugin's session-token route: clients must get tokens from /oauth2/token instead
    plugins: [
      // Signs access tokens and publishes the public keys at /api/auth/jwks.
      // No session JWT header, so a browser session can never pass as an access token.
      jwt({ disableSettingJwtHeader: true }),

      // Companies, members and roles. Whoever creates a company is its admin; invited people are members.
      organization({
        creatorRole: "admin",
        // Step 7: an invitation is accepted only by a signed-in user whose email matches it. This server sends
        // no email, so nobody's email is verified; ALLOW_UNVERIFIED_INVITES="true" (wrangler.jsonc) accepts an
        // unverified match for the demo. That limit is written down in TENANCY.md.
        requireEmailVerificationOnInvitation: env.ALLOW_UNVERIFIED_INVITES !== "true",
      }),

      // The OAuth 2.1 authorization server for MCP clients. It also serves /.well-known/oauth-protected-resource.
      mcp({
        loginPage: "/sign-in", // where /oauth2/authorize sends a user with no session
        consentPage: "/consent", // where the user approves the client
        resource: `${baseURL}/mcp`, // the token audience: a token minted for any other server is rejected
        scopes: SCOPES,
        // DCR is deprecated by the 2026-07-28 spec but still allowed for older clients, so keep it as the fallback.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer", // lets clients with localhost/custom-scheme callbacks register
        clientRegistrationDefaultScopes: SCOPES, // anonymous clients can ask for no more than this
        refreshTokenReuseInterval: 0, // strict refresh-token rotation: a replayed refresh token revokes the family
        // Step between sign-in and consent: pick which company this connection works in.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }): Promise<boolean> => {
            const { results } = await env.DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`)
              .bind(user.id)
              .all<{ organizationId: string }>();
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            if (!results.some((m) => m.organizationId === active)) return true; // stale or missing company: ask
            return !isContinuation && results.length > 1; // several companies: ask once per new connection
          },
          // Consent (and the token) is recorded per company.
          consentReferenceId: ({ session }) => {
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            if (!active) throw new APIError("BAD_REQUEST", { message: "Pick a company first" });
            return active;
          },
        },
        // Stamp the chosen company into the access token. Tools read it from the verified token, never from arguments.
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) throw new APIError("FORBIDDEN", { message: "No company chosen for this connection" });
          return { [ORG_CLAIM]: referenceId };
        },
      }),

      // Client ID Metadata Documents: the client's id is a URL to its own description (the spec's preferred way).
      cimd({ fetchClientMetadataResource: workersMetadataFetch, metadataProfile: "mcp-2026-07-28" }),
    ],
    databaseHooks: {
      user: {
        create: {
          // First sign-up: create a personal company where this user is the admin.
          after: async (user) => {
            const org = await auth.api.createOrganization({
              body: { name: `${user.name || user.email}'s company`, slug: `personal-${user.id.toLowerCase()}`, userId: user.id },
            });
            // The sign-up session is created before this hook runs, so point it at the new company too.
            await env.DB.prepare(`UPDATE session SET activeOrganizationId = ? WHERE userId = ? AND activeOrganizationId IS NULL`)
              .bind(org?.id ?? null, user.id)
              .run();
          },
        },
      },
      session: {
        create: {
          // Every new session starts in the user's first company, so most users never see the picker.
          before: async (session) => {
            const row = await env.DB.prepare(
              `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();
            return { data: { ...session, activeOrganizationId: row?.organizationId ?? null } };
          },
        },
      },
    },
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

// One auth instance per Worker isolate (env never changes inside an isolate). Shared by index.ts and the company tools.
let cached: Auth | undefined;
export const getAuth = (env: Env): Auth => (cached ??= createAuth(env));
