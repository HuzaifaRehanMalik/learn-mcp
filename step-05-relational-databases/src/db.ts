import { Client } from "pg";

// Runs one fixed, parameterized query on Neon and returns its rows.
// A Worker can't keep a connection open between requests, so each call opens one and closes it.
// shortcut: a new TCP + TLS connection per query (~50-100 ms); step 6 moves this behind Hyperdrive's pool.
export async function query<T>(env: Env, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  // Without a listener, a dropped connection becomes an unhandled 'error' event and crashes the request.
  client.on("error", (err) => console.error("Postgres connection error:", err.message));
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as T[];
  } finally {
    await client.end().catch(() => {}); // already closed is fine
  }
}
