import { Client } from "pg";

export type Row = Record<string, unknown>;
// Runs one fixed, parameterized query inside the current tool call's transaction.
export type Query = <T = Row>(sql: string, params?: unknown[]) => Promise<T[]>;

// The ONLY way a tool reaches the sales database (book lesson 19.9).
// One transaction per tool call: set the company, run the tool's queries, commit.
// set_config(..., true) is LOCAL to the transaction, so the company ends with it and a pooled connection
// never carries one company's setting into the next caller's request. A plain SET would last for the session.
// orgId comes from the verified token (see index.ts), never from a tool argument.
export async function forTenant<T>(env: Env, orgId: string, fn: (q: Query) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the company from the token");
  // Hyperdrive keeps a warm pool of connections next to Neon, so a new Client per call is cheap:
  // "connecting" reaches Hyperdrive's pool in the same data center, not a fresh TCP + TLS handshake to Neon.
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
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

// Logs that a database call failed without logging rows: only the tool name and Postgres's error code.
// A pg error's message and detail can contain row values (e.g. `Key (email)=(...) already exists`).
export function logDbError(tool: string, err: unknown) {
  const e = err as { code?: string; name?: string };
  console.error(`${tool}: database error ${e.code ?? e.name ?? "unknown"}`);
}
