import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import worker from "../src/index";
import { addMember, asOwner, callTool, removeMember, seedCompanyFromDemo } from "./helpers";
import { BATCH_SIZE, handleImportMessage, parseCsv, readImportCsv, type ImportMessage, type ImportRow } from "../src/imports";
import type { Caller as Identity } from "../src/index";

// Step 12: bulk CSV import through the order-imports queue.
const ORG = "import-co";
const OTHER = "import-other-co";
const ivan: Identity = { userId: "ivan", orgId: ORG, role: "member" };
const olga: Identity = { userId: "olga", orgId: OTHER, role: "admin" };

const orderCount = async (orgId: string) =>
  (await asOwner<{ n: number }>(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0].n;

let customers: string[] = [];
let products: string[] = [];

beforeAll(async () => {
  await seedCompanyFromDemo(ORG);
  await seedCompanyFromDemo(OTHER);
  await addMember(ORG, "ivan", "member");
  await addMember(OTHER, "olga", "admin");
  customers = (await asOwner<{ email: string }>(ORG, "SELECT email FROM customers WHERE org_id = $1 ORDER BY email", [ORG])).map((r) => r.email);
  products = (await asOwner<{ name: string }>(ORG, "SELECT name FROM products WHERE org_id = $1 ORDER BY name", [ORG])).map((r) => r.name);
});

// n good rows, with three bad ones at rows 4, 25 and n.
function sampleCsv(n: number) {
  const lines = ["customer_email,product,quantity,order_date"];
  for (let i = 1; i <= n; i++) {
    if (i === 4) lines.push(`${customers[0]},Flux Capacitor,1,2026-11-20`); // not in the catalog
    else if (i === 25) lines.push(`${customers[1]},"${products[0]}",lots,2026-11-20`); // not a number
    else if (i === n) lines.push(`nobody@nowhere.test,${products[1]},2,`); // not a customer
    else lines.push(`${customers[i % customers.length]},"${products[i % products.length]}",${(i % 5) + 1},2026-11-${String((i % 28) + 1).padStart(2, "0")}`);
  }
  return lines.join("\r\n") + "\r\n";
}

async function waitUntilFinished(importId: string, who: Identity, seconds = 60) {
  for (let i = 0; i < seconds * 2; i++) {
    const res = await callTool("get_import_status", { import_id: importId }, who);
    if (res.structuredContent?.finished) return res;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`import ${importId} did not finish in ${seconds}s`);
}

// A message exactly as bulk_import_orders sends it, for an import recorded straight in the database.
async function plantImport(who: Identity, rows: ImportRow[], batches = 1) {
  const import_id = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  await asOwner(who.orgId, `INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)`,
    [who.orgId, import_id, who.userId, rows.length, batches]);
  const msg = (batch: number, part: ImportRow[]): ImportMessage =>
    ({ kind: "order-import", envelope: { orgId: who.orgId, userId: who.userId, requestId: "test" }, import_id, batch, rows: part });
  return { import_id, msg };
}
const goodRow = (row_number: number): ImportRow =>
  ({ row_number, customer_email: customers[0], product: products[0], quantity: "1", order_date: "2026-11-15" });

describe("reading the CSV", () => {
  it("handles quotes, commas inside quotes and CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n\r\n')).toEqual([["a", "b"], ["x, y", 'say "hi"']]);
  });

  it("refuses a wrong header, too many rows and an empty file before anything is queued", () => {
    expect(readImportCsv("email,product,qty\na,b,1")).toMatchObject({ error: expect.stringContaining("Missing: customer_email, quantity") });
    expect(readImportCsv("customer_email,product,quantity,price\na,b,1,2")).toMatchObject({ error: expect.stringContaining("Not allowed: price") });
    expect(readImportCsv("customer_email,product,quantity")).toMatchObject({ error: expect.stringContaining("at least one row") });
    const big = ["customer_email,product,quantity", ...Array.from({ length: 1001 }, () => "a@b.c,x,1")].join("\n");
    expect(readImportCsv(big)).toMatchObject({ error: expect.stringContaining("limit is 1000") });
  });

  it("accepts the columns in any order, order_date optional", () => {
    const r = readImportCsv("quantity,Product,customer_email\n3,Stapler,a@b.c\n");
    expect(r).toEqual({ rows: [{ row_number: 1, customer_email: "a@b.c", product: "Stapler", quantity: "3", order_date: "" }] });
  });
});

describe("bulk_import_orders through the queue", () => {
  it("returns an import id at once; the consumer imports the good rows and reports the bad ones with reasons", async () => {
    const before = await orderCount(ORG);
    const n = BATCH_SIZE + 10; // two batches
    const started = await callTool("bulk_import_orders", { csv: sampleCsv(n) }, ivan);
    expect(started.isError).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ total_rows: n, batches: 2 });
    const done = await waitUntilFinished(started.structuredContent.import_id, ivan);
    expect(done.structuredContent).toMatchObject({ status: "finished", rows_done: n - 3, rows_failed: 3, rows_waiting: 0 });
    expect(done.structuredContent.failures.map((f: any) => f.row)).toEqual([4, 25, n]);
    expect(done.structuredContent.failures[0].reason).toContain("Flux Capacitor");
    expect(done.structuredContent.failures[1].reason).toContain("quantity");
    expect(done.structuredContent.failures[2].reason).toContain("nobody@nowhere.test");
    expect(await orderCount(ORG)).toBe(before + n - 3);
  });

  it("refuses a bad header with a clear error and queues nothing", async () => {
    const res = await callTool("bulk_import_orders", { csv: "who,what\nx,y\n" }, ivan);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("The header must be");
  });
});

describe("the consumer is safe to retry", () => {
  it("a message delivered twice creates each order once", async () => {
    const { import_id, msg } = await plantImport(ivan, [goodRow(1), goodRow(2), goodRow(3)]);
    const before = await orderCount(ORG);
    const m = msg(1, [goodRow(1), goodRow(2), goodRow(3)]);
    expect(await handleImportMessage(env, m)).toBe("written");
    expect(await handleImportMessage(env, m)).toBe("ignored"); // already finished
    expect(await orderCount(ORG)).toBe(before + 3);
    const status = await callTool("get_import_status", { import_id }, ivan);
    expect(status.structuredContent).toMatchObject({ status: "finished", rows_done: 3 });
  });

  it("a retry after a partial batch skips the rows that were already saved", async () => {
    const rows = [goodRow(1), goodRow(2), goodRow(3), goodRow(4)];
    const { import_id, msg } = await plantImport(ivan, rows, 2);
    const before = await orderCount(ORG);
    await handleImportMessage(env, msg(1, rows.slice(0, 2)));
    // the whole import arrives again (say a message was redelivered after a timeout)
    await handleImportMessage(env, msg(1, rows.slice(0, 2)));
    await handleImportMessage(env, msg(2, rows.slice(2)));
    expect(await orderCount(ORG)).toBe(before + 4);
    expect((await callTool("get_import_status", { import_id }, ivan)).structuredContent.rows_done).toBe(4);
  });

  it("the queue handler acks a handled message and retries one that hit a database outage", async () => {
    const { msg } = await plantImport(ivan, [goodRow(1)]);
    const ok = createMessageBatch("order-imports", [{ id: "m1", timestamp: new Date(), attempts: 1, body: msg(1, [goodRow(1)]) }]);
    const ctx1 = createExecutionContext();
    await worker.queue(ok, env);
    expect(await getQueueResult(ok, ctx1)).toMatchObject({ explicitAcks: ["m1"], retryMessages: [] });

    const { msg: msg2 } = await plantImport(ivan, [goodRow(1)]);
    const down = { ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: "postgresql://nobody:x@127.0.0.1:1/none" } } as Env;
    const bad = createMessageBatch("order-imports", [{ id: "m2", timestamp: new Date(), attempts: 1, body: msg2(1, [goodRow(1)]) }]);
    const ctx2 = createExecutionContext();
    await worker.queue(bad, down);
    expect(await getQueueResult(bad, ctx2)).toMatchObject({ explicitAcks: [], retryMessages: [{ msgId: "m2" }] });
  });

  it("a message from the dead-letter queue records its rows as failed, so the import still finishes", async () => {
    const { import_id, msg } = await plantImport(ivan, [goodRow(1), goodRow(2)]);
    const before = await orderCount(ORG);
    expect(await handleImportMessage(env, msg(1, [goodRow(1), goodRow(2)]), true)).toBe("written");
    expect(await orderCount(ORG)).toBe(before);
    const s = (await callTool("get_import_status", { import_id }, ivan)).structuredContent;
    expect(s).toMatchObject({ status: "finished", rows_failed: 2 });
    expect(s.failures[0].reason).toContain("after several tries");
  });
});

describe("tenant isolation and authority at run time", () => {
  it("removing the user mid-import refuses the remaining batches instead of writing them", async () => {
    const mia: Identity = { userId: "mia", orgId: ORG, role: "member" };
    await addMember(ORG, "mia", "member");
    const rows = [goodRow(1), goodRow(2), goodRow(3), goodRow(4)];
    const { import_id, msg } = await plantImport(mia, rows, 2);
    const before = await orderCount(ORG);
    expect(await handleImportMessage(env, msg(1, rows.slice(0, 2)))).toBe("written");
    await removeMember(ORG, "mia"); // an admin removes her while batch 2 waits in the queue
    expect(await handleImportMessage(env, msg(2, rows.slice(2)))).toBe("refused");
    expect(await orderCount(ORG)).toBe(before + 2); // only batch 1
    const [imp] = await asOwner<{ status: string; refused_reason: string }>(ORG,
      "SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [ORG, import_id]);
    expect(imp.status).toBe("refused");
    expect(imp.refused_reason).toContain("no longer a member");
  });

  it("a message whose envelope names another company can't write into the company that owns the import", async () => {
    const { import_id, msg } = await plantImport(ivan, [goodRow(1)]);
    const forged = { ...msg(1, [goodRow(1)]), envelope: { orgId: OTHER, userId: "olga", requestId: "forged" } };
    const [a, b] = [await orderCount(ORG), await orderCount(OTHER)];
    expect(await handleImportMessage(env, forged)).toBe("ignored"); // OTHER has no import with that id
    expect([await orderCount(ORG), await orderCount(OTHER)]).toEqual([a, b]);
    const [row] = await asOwner<{ status: string }>(ORG, "SELECT status FROM imports WHERE org_id = $1 AND import_id = $2", [ORG, import_id]);
    expect(row.status).toBe("running");
  });

  it("a message for a member's own company but someone else's import is dropped", async () => {
    await addMember(ORG, "nina", "member");
    const { msg } = await plantImport(ivan, [goodRow(1)]);
    const before = await orderCount(ORG);
    const asNina = { ...msg(1, [goodRow(1)]), envelope: { orgId: ORG, userId: "nina", requestId: "x" } };
    expect(await handleImportMessage(env, asNina)).toBe("ignored");
    expect(await orderCount(ORG)).toBe(before);
  });

  it("get_import_status shows an import only to the person who started it", async () => {
    const { import_id } = await plantImport(ivan, [goodRow(1)]);
    expect((await callTool("get_import_status", { import_id }, ivan)).isError).toBeFalsy();
    expect((await callTool("get_import_status", { import_id }, olga)).isError).toBe(true); // another company
    expect((await callTool("get_import_status", { import_id }, { userId: "nina", orgId: ORG, role: "admin" })).isError).toBe(true);
  });
});
