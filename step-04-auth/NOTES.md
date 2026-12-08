# Step 04 notes: Authorization with Better Auth and D1

Live MCP URL: https://learn-mcp-step-04.huzaifarehan-dev.workers.dev/mcp

Project defence video: TODO (add the link after recording)

## What changed since step 3

The notes server now sits behind OAuth sign-in. Better Auth runs inside the same Worker as the **authorization server** (it signs people in and issues tokens) and the MCP endpoint is the **resource server** (it only checks tokens).

| Piece | Where | What it does |
|---|---|---|
| `mcp()` plugin | `src/auth.ts` | The OAuth 2.1 server: `/api/auth/oauth2/authorize`, `/token`, `/register`, and `/.well-known/oauth-protected-resource`. Tokens are bound to `<url>/mcp` as their audience. |
| `jwt()` plugin | `src/auth.ts` | Signs access tokens (EdDSA) and publishes the public keys at `/api/auth/jwks`. Its session-token route and header are turned off, so no browser session JWT can pass as an access token. |
| `organization()` plugin | `src/auth.ts` | Companies (tenants), members and roles. The creator of a company is `admin`; others are `member`. |
| `cimd()` plugin | `src/auth.ts` | Client ID Metadata Documents: the client's id is an HTTPS URL to its own description. |
| D1 (`DB`) | `migrations/0001_better_auth.sql` | Users, sessions, companies, members, OAuth clients, consents, refresh tokens, signing keys. |
| KV (`NOTES`) | `src/notes.ts` | Notes, now under `org:<orgId>:user:<userId>:note:<noteId>`. |
| Pages | `src/pages.ts` | `/sign-in` (sign in or create account), `/select-company`, `/consent`. |

### The flow, start to finish

1. Claude or ChatGPT calls `/mcp` with no token and gets **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. It reads that document, which names our auth server (`/api/auth`), then reads `/.well-known/oauth-authorization-server/api/auth` for the endpoints.
3. It identifies itself: by CIMD (its `client_id` is a URL) or, if it doesn't do CIMD, by registering at `/oauth2/register` (DCR).
4. The browser opens `/oauth2/authorize` (PKCE S256 required). No session: our `/sign-in` page. First sign-up creates a personal company with you as admin.
5. If you belong to several companies, `/select-company` asks which one this connection is for. Then `/consent` asks you to allow the app.
6. The app swaps the code for a token. The token carries `sub` (you) and `https://learn-mcp.dev/org_id` (the company you picked), signed by our key, audience `<url>/mcp`, valid 1 hour, with a refresh token.
7. Every `/mcp` call: `requireMcpAuth` checks signature, issuer, audience and expiry. Then we look up your **role** in D1's `member` table on that very request (so removing someone works at once) and pass `{ userId, orgId, role }` to the tools. Tools never take identity from arguments.

### Which client registration do Claude and ChatGPT use?

Our metadata advertises both `client_id_metadata_document_supported: true` (CIMD) and a `registration_endpoint` (DCR, the fallback the 2026-07-28 spec still allows). A client prefers CIMD when the server advertises it. To see what each one actually used, after connecting run:

```powershell
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT clientId, name, clientDiscoveryId, createdAt FROM oauthClient"
```

A `clientId` that is an `https://` URL is a CIMD client; a random string is a DCR client.

- Claude: **CIMD**. Its `clientId` is `https://claude.ai/oauth/mcp-oauth-client-metadata` (checked 2026-12-08).
- ChatGPT: **CIMD**. Its `clientId` is `https://chatgpt.com/oauth/client.json` (checked 2026-12-08).

Neither client registered through DCR, so the `/oauth2/register` fallback is only there for older clients.

## Tools

| Tool | Who may call it | Notes |
|---|---|---|
| `create_note`, `list_notes`, `get_note`, `delete_note` | any signed-in member | Only ever touch keys under your own company and user prefix. |
| `list_company_members` | admins only | A member gets `403 Forbidden: only company admins can list members.` as a tool error the model can explain. |
| `note://{id}` resource, `summarize_notes` prompt | any signed-in member | Same per-user prefix as the tools. |

**Tenant-isolation decision:** the company comes from the signed token (chosen at sign-in), and the role comes from D1 on every request. A tool argument can never name another company or user, and the KV prefix makes another user's note unreachable even with its id.

## Security review (README prompt 8)

- **Token validation:** signature (JWKS from the auth instance), issuer, audience = this `/mcp`, expiry: all checked by `requireMcpAuth`. A forged token gets 401 (tested). Better Auth 1.7 does not yet check `typ: at+jwt` in `requireMcpAuth` (fixed in 1.8); we close that gap by disabling the JWT plugin's `/token` route and header, so no other kind of JWT is ever signed with our key.
- **Redirect URIs:** must exactly match what the client registered; PKCE S256 is mandatory; the signed `oauth_query` stops anyone from changing `redirect_uri` mid-flow. The consent page shows the redirect host and treats the client's name as a claim ("a name the app chose for itself").
- **Open DCR:** anyone can register a client. That is the price of supporting older clients. Their scopes are capped to ours (`clientRegistrationDefaultScopes`) and the user still has to consent.
- **Refresh tokens:** strict rotation (`refreshTokenReuseInterval: 0`), so a replayed refresh token revokes the family.
- **Secrets:** `BETTER_AUTH_SECRET` is set with `wrangler secret put`, never in code. Only `.dev.vars.example` is committed.
- **Pages:** strict Content-Security-Policy with a nonce, `frame-ancestors 'none'` (no clickjacking the Allow button), `no-store`, `no-referrer`. All client-supplied text is HTML-escaped; the client logo is never loaded.
- **CORS:** `/mcp` sends no CORS allow headers: Claude and ChatGPT call it from their servers, not from a browser page. Better Auth only trusts its own origin for cookie-based calls.
- **CIMD fetch:** Workers can't pin DNS, so the fetcher refuses non-HTTPS, IP-literal and localhost hosts and all redirects, and relies on Cloudflare's edge not routing to private networks.
- **Known gaps (fine for a demo):** emails are not verified, and Better Auth's rate limiter is in-memory per isolate.

## SSO and Enterprise-Managed Authorization (README prompt 9, written up, not built)

- **SSO** (`@better-auth/sso`) changes *how a person proves who they are*: instead of our password form, `/sign-in` sends them to their company's Okta or Entra, which sends back an OIDC/SAML assertion. After that, the connector flow is unchanged: same consent, same token, same roles from our `member` table. SSO proves identity; our server still decides permissions.
- **Enterprise-Managed Authorization** removes the person from the loop: the company's identity provider gives the AI app an **ID-JAG** (an identity assertion JWT) for our server, and the app trades it at our token endpoint (JWT-bearer grant) for our own access token. An admin decides once, in the IdP, which employees may use the connector, and nobody clicks a consent screen.
- **To accept an ID-JAG our auth server would need to:** fetch the IdP's published keys and check the signature; check `iss` is a trusted IdP for that company, `aud` is our issuer, and `exp`/`iat` are fresh; check its `resource` is our `/mcp`; map `sub` (and `email`, for existing accounts) to a user and their company; then issue our normal token with the same `org_id` claim.
- **Does Better Auth support it?** Not in core 1.7.30 (checked 2026-12-08: no ID-JAG or token-exchange grant in `better-auth` / `@better-auth/oauth-provider`). A community plugin, `better-auth-id-jag`, exists, so we did not build it.

## Run, test, deploy

```powershell
npm install
npm run typecheck
npm test
npm run db:migrate:remote
npm run deploy
```

Tests (14): the step 3 notes/resources/prompts tests now run as a signed-in identity, plus `auth.test.ts`: 401 with the discovery pointer without a token, a forged token is rejected, protected-resource metadata, one user can't read or delete another's note, the same user in another company sees nothing, and `list_company_members` is admin only.

## How to test in each client

- **claude.ai / Claude Desktop:** Settings, Connectors, Add custom connector, paste the `/mcp` URL, click Connect. Sign up on our page, allow, then ask "create a note..." and "list company members".
- **ChatGPT:** Settings, Apps and Connectors, developer mode, create a connector with the `/mcp` URL and OAuth. Sign in with the same account; you should see the same notes.

## Reflection

- **What I learned:** my MCP server never handles passwords for Claude or ChatGPT. It is a resource server that only checks a signed token, and Better Auth inside the same Worker is the authorization server that signs people in and issues that token. The 401 with `resource_metadata` is not an error; it is the doorbell that starts the whole sign-in. Identity (user, company) must come from the verified token and never from a tool argument, because the model writes tool arguments and a prompt could make it ask for someone else's data. I also learned the difference between authentication (who you are: the token's `sub`) and authorization (what you may do: the role, read from D1 on every request so removing someone works at once). I checked D1 after connecting and saw that both Claude and ChatGPT identified themselves with CIMD (their client id is a URL to their own metadata), so DCR is only a fallback today.
- **What was hard and how I got past it:** the office PC is low on memory, so `npm test` ran out of memory and the 20-call concurrency test timed out. I ran the tests one file at a time with more memory (`--no-file-parallelism`, `NODE_OPTIONS=--max-old-space-size=4096`) and then put `fileParallelism: false` and `testTimeout: 20000` in `vitest.config.ts` so it just works. When I created the D1 database and KV namespace, wrangler offered to add the binding to my config for me; I said no because the bindings were already in `wrangler.jsonc` with the right names, and pasted only the ids. Understanding the OAuth flow itself was the hardest part; following one request from the 401 through discovery, sign-in, consent and token made it click.
- **What I will learn next on my own:** relational data in Postgres (step 5), so notes and companies live in real tables with foreign keys instead of KV key prefixes; and SSO with a free Okta developer account plus Enterprise-Managed Authorization (ID-JAG), so a company's IT can decide which employees may use the connector.

## Defence talking points (for the video)

1. **It works:** connect in Claude, sign in, create a note, list it; open ChatGPT, same account, same note.
2. **One tool end to end:** `create_note` → `/mcp` → `requireMcpAuth` checks signature, issuer, audience, expiry → role looked up in D1 → note saved under `org:<org>:user:<user>:note:<id>`.
3. **One tenant-isolation decision:** the company comes from the signed token, not from a tool argument, and every KV key is prefixed with company and user, so another user's note id finds nothing.
4. **One change I made:** `fileParallelism: false` and a 20 s timeout in `vitest.config.ts` so the tests run on my low-memory PC.
