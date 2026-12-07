import { expect, it } from "vitest";
import { callTool } from "./helpers";

it("20 concurrent create_note calls each get their own note", async () => {
  const titles = Array.from({ length: 20 }, (_, i) => `note ${i}`);

  // Fire all 20 at the same time and wait for every reply
  const results = await Promise.all(titles.map((title) => callTool("create_note", { title, body: "x" })));

  // Each reply must carry its OWN title, and every id must be different
  results.forEach((r, i) => expect(r.structuredContent.title).toBe(titles[i]));
  expect(new Set(results.map((r) => r.structuredContent.id)).size).toBe(20);
});
