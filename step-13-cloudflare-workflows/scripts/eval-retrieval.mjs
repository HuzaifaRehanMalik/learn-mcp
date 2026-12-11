// Measures retrieval on evals/retrieval.json: found-in-the-top-three and correct abstentions, per embedder.
// Run: npm run eval:retrieval              (the real bge-m3 model, through Wrangler's login)
//      $env:EMBEDDER="test"; npm run eval:retrieval   (the test embedder, as CI does)
// Same math as the Worker's SQL: cosine similarity = 1 - (a <=> b). It also prints a threshold sweep to tune
// THRESHOLDS in src/retrieval.ts. Exits 1 if a score is below the baseline in evals/retrieval.json.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cosine, splitIntoPassages, THRESHOLDS } from "../src/retrieval.ts";
import { getEmbedder } from "./embedder.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export async function scoreRetrieval(embedder, threshold) {
  const evalSet = JSON.parse(await readFile(here("../evals/retrieval.json"), "utf8"));
  const corpus = {};
  for (const set of ["a", "b"]) {
    const dir = here(`../policies/company-${set}/`);
    const passages = [];
    for (const f of (await readdir(dir)).filter((x) => x.endsWith(".md")).sort()) {
      for (const p of splitIntoPassages(await readFile(dir + f, "utf8")).passages) passages.push({ document: f.replace(/\.md$/, ""), ...p });
    }
    const vecs = await embedder.embed(passages.map((p) => p.content));
    corpus[set] = passages.map((p, i) => ({ ...p, v: vecs[i] }));
  }
  const qv = await embedder.embed(evalSet.questions.map((q) => q.q));
  const rows = evalSet.questions.map((q, i) => ({
    ...q,
    top: corpus[q.set].map((p) => ({ document: p.document, line: p.line, s: cosine(qv[i], p.v) })).sort((x, y) => y.s - x.s).slice(0, 3),
  }));
  const score = (t) => {
    const r = { found_in_top3: 0, answerable: 0, abstained_correctly: 0, off_topic: 0 };
    for (const q of rows) {
      const kept = q.top.filter((p) => p.s >= t);
      if (q.expect === "abstain") { r.off_topic++; if (kept.length === 0) r.abstained_correctly++; }
      else { r.answerable++; if (kept.some((p) => p.document === q.expect.document && p.line === q.expect.line)) r.found_in_top3++; }
    }
    return r;
  };
  return { rows, result: score(threshold), score, baseline: evalSet.baseline[embedder.name] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const embedder = await getEmbedder();
  try {
    const threshold = THRESHOLDS[embedder.name];
    const { rows, result, score, baseline } = await scoreRetrieval(embedder, threshold);
    for (const q of rows) {
      const best = q.top[0];
      console.log(`[${q.set}] ${q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`} <- top ${best.document}:${best.line} ${best.s.toFixed(3)} | ${q.q}`);
    }
    console.log(`\nEmbedder ${embedder.name}, threshold ${threshold}`);
    console.log(`found in top 3: ${result.found_in_top3}/${result.answerable}, abstained correctly: ${result.abstained_correctly}/${result.off_topic}`);
    console.log("Threshold sweep (found / abstained):");
    for (let t = 0.2; t <= 0.81; t += 0.05) { const s = score(t); console.log(`  ${t.toFixed(2)}: ${s.found_in_top3}/${s.answerable}  ${s.abstained_correctly}/${s.off_topic}`); }
    if (result.found_in_top3 < baseline.found_in_top3 || result.abstained_correctly < baseline.abstained_correctly) {
      console.error(`Below the baseline (${baseline.found_in_top3} found, ${baseline.abstained_correctly} abstained).`);
      process.exitCode = 1;
    }
  } finally {
    await embedder.dispose();
  }
}
