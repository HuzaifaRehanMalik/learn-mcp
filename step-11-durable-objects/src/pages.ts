import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth } from "./auth";

// The tiny sign-in, consent and company-picker pages the OAuth flow sends the browser to.
// Plain HTML plus a few lines of script; every page passes the signed OAuth query back as `oauth_query`.

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string, script: string): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style nonce="${nonce}">
body{font-family:system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px;color:#1a1a1a}
h1{font-size:1.4rem}form,section{border:1px solid #ddd;border-radius:8px;padding:16px;margin:16px 0}
label{display:block;margin:8px 0 4px}input{width:100%;padding:8px;box-sizing:border-box}
button{margin-top:12px;padding:8px 14px;border-radius:6px;border:1px solid #333;background:#111;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#111}#err{color:#b00020}code{background:#f3f3f3;padding:1px 4px}
</style></head><body><h1>${esc(title)}</h1>${body}<p id="err" role="alert"></p>
<script nonce="${nonce}">
const oauthQuery = location.search.slice(1);
const show = (m) => (document.getElementById("err").textContent = m);
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || j.error_description || "Request failed (" + r.status + ")");
  return j;
}
const follow = (j) => { if (j && j.url) location.href = j.url; };
${script}
</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const errorPage = (message: string, status = 400) =>
  new Response(`<!doctype html><title>Error</title><p>${esc(message)}</p>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });

// Keep only the parameters Better Auth signed, then check the signature (a changed or expired query fails).
async function verifiedQuery(auth: Auth, request: Request): Promise<URLSearchParams | null> {
  const params = new URL(request.url).searchParams;
  const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const query = new URLSearchParams([...params].filter(([k]) => signed.has(k))).toString();
  const { secret } = await auth.$context;
  return (await verifyOAuthQueryParams(query, secret)) ? new URLSearchParams(query) : null;
}

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom Sales",
    `<p>Sign in to connect your sales data to your AI app.</p>
<form id="in"><label for="ie">Email</label><input id="ie" type="email" autocomplete="email" required>
<label for="ip">Password</label><input id="ip" type="password" autocomplete="current-password" required>
<button>Sign in</button></form>
<form id="up"><p><b>New here?</b> Create an account. You get your own company, where you are the admin.</p>
<label for="un">Name</label><input id="un" autocomplete="name" required>
<label for="ue">Email</label><input id="ue" type="email" autocomplete="email" required>
<label for="upw">Password (8+ characters)</label><input id="upw" type="password" minlength="8" autocomplete="new-password" required>
<button>Create account</button></form>`,
    `const val = (id) => document.getElementById(id).value;
document.getElementById("in").onsubmit = async (e) => { e.preventDefault(); show("");
  try { follow(await post("/api/auth/sign-in/email", { email: val("ie"), password: val("ip") })); } catch (x) { show(x.message); } };
document.getElementById("up").onsubmit = async (e) => { e.preventDefault(); show("");
  try {
    const j = await post("/api/auth/sign-up/email", { name: val("un"), email: val("ue"), password: val("upw") });
    if (j && j.url) return follow(j);
    follow(await post("/api/auth/oauth2/continue", { created: true }));
  } catch (x) { show(x.message); } };`,
  );
}

export async function consentPage(auth: Auth, request: Request): Promise<Response> {
  const query = await verifiedQuery(auth, request);
  if (!query) return errorPage("This sign-in link was changed or has expired. Start connecting again from your AI app.");
  const clientId = query.get("client_id") ?? "";
  let client: { client_name?: string; client_uri?: string };
  try {
    client = (await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers })) as typeof client;
  } catch {
    return errorPage("Unknown app, or you are not signed in. Start connecting again from your AI app.", 401);
  }
  // Show where the answer goes: the host of the signed redirect_uri (or the whole URI for custom schemes).
  const redirect = query.get("redirect_uri") ?? "";
  let redirectShown = redirect;
  try {
    const u = new URL(redirect);
    if (u.host) redirectShown = u.host;
  } catch {}
  let idHost = "";
  if (clientId.startsWith("https://")) idHost = new URL(clientId).host; // CIMD client: its id is a URL
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);
  const name = client.client_name || "An app";
  return page(
    "Allow access to your sales data?",
    `<section><p><b>${esc(name)}</b> (a name the app chose for itself) wants to read your sales data.</p>
<p>After you allow it, you will be sent to <code>${esc(redirectShown)}</code>.</p>
${idHost ? `<p>The app's identity document is hosted at <code>${esc(idHost)}</code>.</p>` : ""}
<p>It asks for: ${scopes.map((s) => `<code>${esc(s)}</code>`).join(" ") || "no scopes"}</p>
<button id="yes">Allow</button> <button id="no" class="secondary">Deny</button></section>`,
    `document.getElementById("yes").onclick = async () => { try { follow(await post("/api/auth/oauth2/consent", { accept: true })); } catch (x) { show(x.message); } };
document.getElementById("no").onclick = async () => { try { follow(await post("/api/auth/oauth2/consent", { accept: false })); } catch (x) { show(x.message); } };`,
  );
}

export async function selectCompanyPage(auth: Auth, request: Request): Promise<Response> {
  if (!(await verifiedQuery(auth, request))) return errorPage("This sign-in link was changed or has expired. Start connecting again.");
  let orgs: { id: string; name: string }[];
  try {
    orgs = await auth.api.listOrganizations({ headers: request.headers });
  } catch {
    return errorPage("You are not signed in. Start connecting again from your AI app.", 401);
  }
  const buttons = orgs.map((o) => `<button class="secondary" data-org="${esc(o.id)}">${esc(o.name)}</button><br>`).join("");
  return page(
    "Which company?",
    `<section><p>Your sales data and permissions in this connection belong to the company you pick.</p>${buttons || "<p>You are not in any company.</p>"}</section>`,
    `document.querySelectorAll("[data-org]").forEach((b) => (b.onclick = async () => { show("");
  try {
    await post("/api/auth/organization/set-active", { organizationId: b.dataset.org });
    follow(await post("/api/auth/oauth2/continue", { postLogin: true }));
  } catch (x) { show(x.message); } }));`,
  );
}

// Step 7: where an invited person accepts. The invitation link comes from the invite_member tool.
// Better Auth's own accept endpoint does the checks: the invitation is pending and not expired, and the
// signed-in user's email matches it (verified, unless ALLOW_UNVERIFIED_INVITES is "true"; see TENANCY.md).
export async function acceptInvitationPage(auth: Auth, request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  const { adapter } = await auth.$context;
  const inv = id ? await adapter.findOne<{ email: string; role: string; status: string; organizationId: string }>({
    model: "invitation", where: [{ field: "id", value: id }],
  }) : null;
  if (!inv || inv.status !== "pending") return errorPage("This invitation doesn't exist or was already used.", 404);
  const org = await adapter.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: inv.organizationId }] });
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const script = `const val = (id) => document.getElementById(id).value;
async function send(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || "Request failed (" + r.status + ")");
  return j;
}
const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onsubmit = async (e) => { e.preventDefault(); show(""); try { await fn(); } catch (x) { show(x.message); } }; };
on("in", async () => { await send("/api/auth/sign-in/email", { email: val("ie"), password: val("ip") }); location.reload(); });
on("up", async () => { await send("/api/auth/sign-up/email", { name: val("un"), email: val("ue"), password: val("upw") }); location.reload(); });
on("acc", async () => { await send("/api/auth/organization/accept-invitation", { invitationId: ${JSON.stringify(id)} });
  document.getElementById("acc").innerHTML = "<p><b>Done.</b> In Claude or ChatGPT, disconnect and reconnect this server, then pick this company.</p>"; });`;
  const intro = `<p>You were invited to <b>${esc(org?.name)}</b> as <b>${esc(inv.role)}</b>, for <code>${esc(inv.email)}</code>.</p>`;
  if (session) {
    return page("Join a company", `${intro}<p>Signed in as <code>${esc(session.user.email)}</code>.</p>
<form id="acc"><button>Accept invitation</button></form>`, script);
  }
  return page("Join a company", `${intro}<p>Sign in (or create an account) with that email first.</p>
<form id="in"><label for="ie">Email</label><input id="ie" type="email" autocomplete="email" required>
<label for="ip">Password</label><input id="ip" type="password" autocomplete="current-password" required><button>Sign in</button></form>
<form id="up"><label for="un">Name</label><input id="un" autocomplete="name" required>
<label for="ue">Email</label><input id="ue" type="email" autocomplete="email" required>
<label for="upw">Password (8+ characters)</label><input id="upw" type="password" minlength="8" autocomplete="new-password" required>
<button>Create account</button></form>`, script);
}
