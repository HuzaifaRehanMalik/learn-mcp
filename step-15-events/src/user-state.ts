import { DurableObject } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { tenantObjectName, type TenantContext } from "./tenant";

// Step 11: per-user state that must be exact and doesn't belong in Neon.
//
// One UserState object per signed-in user PER COMPANY, named org:<orgId>:user:<userId>. Every request for
// that name reaches the same object, and the object handles one request at a time, so a read-then-write
// (like "count this call, unless the limit is reached") can't be interleaved by a parallel call.
// The /mcp handler stays stateless (createMcpHandler): this object holds application state behind the
// verified user, not an MCP session (that was the old McpAgent pattern, one object per session).
//
// What lives here:
//   draft   an order the user builds over several messages (add_to_draft ... submit_draft)
//   writes  timestamps of this user's write-tool calls in the last minute (the rate limit)
//   subscriptions  (step 15) the events this user follows, where they got to, and the last event they were shown
// What does NOT: orders, customers, anything another person needs to see. Those stay in Neon.

export type DraftLine = { product: string; quantity: number };
export type Draft = { customer_email: string | null; lines: DraftLine[]; updated_at: number; version: number };
export type Subscription = { arguments: string; cursor: string | null; last_event_id: string | null; updated_at: number };
export type RateResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // a draft nobody touched for a day is cleared by the alarm
export const MAX_DRAFT_LINES = 20; // the same limits create_order has, so a draft that fits always submits
export const MAX_QUANTITY = 1000;
const WINDOW_MS = 60_000;

export class UserState extends DurableObject<Env> {
  // ---- Rate limit: a sliding window of the last minute's write calls. ----
  // A refused call is not counted, so a user who waits gets their next call through on time.
  async hit(limit: number): Promise<RateResult> {
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= limit) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put("writes", recent);
    return { ok: true, remaining: limit - recent.length };
  }

  // ---- Draft order ----
  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  // Adds lines (same product = quantities added up) and/or sets the customer. Names arrive already checked
  // against the catalog by the tool, so the draft only ever holds real product names.
  async addToDraft(customer_email: string | null, items: DraftLine[]): Promise<{ draft: Draft } | { error: string }> {
    const current = await this.getDraft();
    const lines = (current?.lines ?? []).map((l) => ({ ...l }));
    for (const item of items) {
      const same = lines.find((l) => l.product.toLowerCase() === item.product.toLowerCase());
      if (same) same.quantity += item.quantity;
      else lines.push({ ...item });
    }
    const tooMany = lines.find((l) => l.quantity > MAX_QUANTITY);
    if (tooMany) return { error: `${tooMany.product} would reach ${tooMany.quantity} units; one line can have at most ${MAX_QUANTITY}. Nothing was changed.` };
    if (lines.length > MAX_DRAFT_LINES) return { error: `A draft can have at most ${MAX_DRAFT_LINES} products. Submit this one first, or clear it. Nothing was changed.` };
    const draft: Draft = {
      customer_email: customer_email ?? current?.customer_email ?? null,
      lines,
      updated_at: Date.now(),
      version: (current?.version ?? 0) + 1,
    };
    await this.ctx.storage.put("draft", draft);
    await this.ctx.storage.setAlarm(draft.updated_at + DRAFT_TTL_MS); // every change pushes the clean-up back a day
    return { draft };
  }

  async clearDraft(): Promise<boolean> {
    const had = (await this.getDraft()) !== null;
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return had;
  }

  // submit_draft clears the draft only after the order is saved, and only if nobody changed it meanwhile
  // (say the user added a line in another chat while the order was being written).
  async clearDraftIf(version: number): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || draft.version !== version) return false;
    await this.clearDraft();
    return true;
  }

  // ---- Event subscriptions (step 15) ----
  // In poll mode the client owns its subscriptions and cursors, so the server could forget them. We still keep
  // what THIS user subscribed to and where they got to, so list_recent_events can say "new since last time"
  // and so we know the last threshold event each user was shown. Keyed by event name.
  async recordSubscription(name: string, argsJson: string, cursor: string | null, lastEventId: string | null) {
    const subs = (await this.ctx.storage.get<Record<string, Subscription>>("subscriptions")) ?? {};
    const prev = subs[name];
    subs[name] = {
      arguments: argsJson, // the subscription arguments, as JSON
      cursor: cursor ?? prev?.cursor ?? null,
      last_event_id: lastEventId ?? prev?.last_event_id ?? null,
      updated_at: Date.now(),
    };
    await this.ctx.storage.put("subscriptions", subs);
    return subs[name];
  }

  async getSubscriptions(): Promise<Record<string, Subscription>> {
    return (await this.ctx.storage.get<Record<string, Subscription>>("subscriptions")) ?? {};
  }

  // Runs on its own, even when no request arrives. With no draft and no alarm the object simply goes idle
  // and Cloudflare evicts it from memory; its storage stays until something is deleted.
  async alarm() {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete("draft");
    else await this.ctx.storage.setAlarm(due); // touched since the alarm was set: check again later
  }
}

// The object's name comes from the VERIFIED company and user (the tenant context), never from tool input.
// Same user id in two companies = two names = two objects, so nothing carries over between companies.
export const userStateName = (who: Pick<TenantContext, "orgId" | "userId">) => tenantObjectName(who, "user", who.userId);

export function userState(env: Env, who: Pick<TenantContext, "orgId" | "userId">) {
  return env.USER_STATE.get(env.USER_STATE.idFromName(userStateName(who)));
}

export const writeLimit = (env: Env) => {
  const n = Number((env as unknown as { WRITE_LIMIT_PER_MINUTE?: string }).WRITE_LIMIT_PER_MINUTE ?? 20);
  return Number.isInteger(n) && n > 0 ? n : 20;
};

const refused = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

// Checks the caller's rate limit for one write call. Returns a recoverable error to send back, or null to go on.
// Fails closed: if the object can't be reached we don't run the write unmetered.
export async function checkWriteLimit(env: Env, who: TenantContext, tool: string) {
  const limit = writeLimit(env);
  let r: RateResult;
  try {
    r = await userState(env, who).hit(limit);
  } catch {
    return refused(`Could not check your rate limit, so ${tool} did not run. Nothing was changed. Wait a few seconds and call it again.`);
  }
  if (r.ok) return null;
  return refused(
    `Rate limit reached: at most ${limit} changes per minute for each user. ${tool} did not run and nothing was changed. ` +
    `Wait ${r.retryAfterSeconds} second(s), then call ${tool} again. Tell the user why there is a short pause.`,
  );
}

// Every tool registered after this call with annotations.readOnlyHint === false checks the limit first.
// Done once, here, so a write tool added in a later step can't forget it (test/user-state.test.ts checks every one).
export function limitWriteTools(server: McpServer, env: Env, who: TenantContext) {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) => {
    const readOnly = (config as { annotations?: { readOnlyHint?: boolean } })?.annotations?.readOnlyHint;
    if (readOnly !== false || typeof handler !== "function") return register(name, config, handler);
    const run = handler as (...a: unknown[]) => unknown;
    return register(name, config, async (...a: unknown[]) => (await checkWriteLimit(env, who, String(name))) ?? run(...a));
  };
}
