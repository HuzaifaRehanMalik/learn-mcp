import { expect, it } from "vitest";
import type { Caller } from "../src/index";
import { callTool } from "./helpers";

// The retrieval question set, run in CI with the test embedder THROUGH THE REAL TOOL (SQL, RLS, threshold).
// It fails if found-in-the-top-three or correct abstentions drop below the baseline in evals/retrieval.json.
// The real model's numbers come from `npm run eval:retrieval` (see NOTES.md).
import evalSet from "../evals/retrieval.json";

const companies: Record<string, Caller> = {
  a: { userId: "ann", orgId: "demo", role: "member" },
  b: { userId: "eli", orgId: "ent-co", role: "member", tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" },
};

it("keeps found-in-the-top-three and abstentions at or above the baseline", async () => {
  const r = { found_in_top3: 0, answerable: 0, abstained_correctly: 0, off_topic: 0 };
  for (const q of evalSet.questions) {
    const res = await callTool("search_sales_policy", { question: q.q }, companies[q.set]);
    const { abstained, passages } = res.structuredContent as { abstained: boolean; passages: { document: string; line: number }[] };
    if (q.expect === "abstain") {
      r.off_topic++;
      if (abstained) r.abstained_correctly++;
    } else {
      r.answerable++;
      const e = q.expect as { document: string; line: number };
      if (passages.some((p) => p.document === e.document && p.line === e.line)) r.found_in_top3++;
    }
  }
  console.log(`retrieval (test embedder): found ${r.found_in_top3}/${r.answerable}, abstained ${r.abstained_correctly}/${r.off_topic}`);
  expect(r.found_in_top3).toBeGreaterThanOrEqual(evalSet.baseline.test.found_in_top3);
  expect(r.abstained_correctly).toBeGreaterThanOrEqual(evalSet.baseline.test.abstained_correctly);
});
