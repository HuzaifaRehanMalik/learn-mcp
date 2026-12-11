import { Client } from "pg";
import type { TenantContext } from "./tenant";

export type Row = Record<string, unknown>;
// Runs one fixed, parameterized query inside the current tool call's transaction.
export type Query = <T = Row>(sql: string, params?: unknown[]) => Promise<T[]>;

// The ONLY way a tool reaches the sales database (book lesson 19.9).
// One transaction per tool call: set the company, run the tool's queries, commit.
// set_config(..., true) is LOCAL to the transaction, so the company ends with it and a pooled connection
// never carries one company's setting into the next caller's request. A plain SET would last for the session.
// The tenant comes from the verified token (see index.ts and tenant.ts), never from a tool argument.
export async function forTenant<T>(env: Env, tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">, fn: (q: Query) => Promise<T>): Promise<T> {
  const orgId = tenant.orgId;
  if (!orgId) throw new Error("forTenant needs the company from the token");
  // Hyperdrive keeps a warm pool of connections next to Neon, so a new Client per call is cheap:
  // "connecting" reaches Hyperdrive's pool in the same data center, not a fresh TCP + TLS handshake to Neon.
  const client = new Client({ connectionString: databaseFor(env, tenant) });
  // Without a listener, a dropped connection becomes an unhandled 'error' event and crashes the request.
  client.on("error", (err) => console.error("Postgres connection error:", (err as { code?: string }).code ?? err.name));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(async <R = Row>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[]);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {}); // a write that failed halfway leaves nothing behind
    throw err;
  } finally {
    await client.end().catch(() => {}); // already closed is fine
  }
}

// THE TENANT ROUTER (step 7): the one place that turns a tenant into a database.
// Shared tier: the shared database, kept apart by row-level security. Dedicated tier: the company's own
// database, through its own Hyperdrive config. Same migrations, same RLS on both, so tools never know the tier.
// Fails closed: a dedicated company whose binding is missing gets an error, never the shared database.
export function databaseFor(env: Env, tenant: Pick<TenantContext, "tier" | "dbBinding">): string {
  if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;
  const name = tenant.dbBinding ?? "";
  const binding = /^HYPERDRIVE_[A-Z0-9_]+$/.test(name) ? (env as unknown as Record<string, Hyperdrive | undefined>)[name] : undefined;
  if (!binding?.connectionString) throw new Error(`No Hyperdrive binding ${JSON.stringify(name)} for a dedicated tenant`);
  return binding.connectionString;
}

// Logs that a database call failed without logging rows: only the tool name and Postgres's error code.
// A pg error's message and detail can contain row values (e.g. `Key (email)=(...) already exists`).
export function logDbError(tool: string, err: unknown) {
  const e = err as { code?: string; name?: string };
  console.error(`${tool}: database error ${e.code ?? e.name ?? "unknown"}`);
}
