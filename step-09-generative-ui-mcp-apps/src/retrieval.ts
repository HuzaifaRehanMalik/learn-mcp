// Step 8: search by meaning. Everything here is plain TypeScript with no Worker-only imports,
// so the Worker, the tests AND the Node scripts (scripts/*.mjs, via Node's type stripping) share it.

export const MODEL = "@cf/baai/bge-m3";
export const DIMS = 1024; // bge-m3's vector length; the column is vector(1024) and must match

// The lowest cosine similarity a passage needs to count as an answer. Below it the tool abstains.
// Different embedders spread similarities differently, so each has its own threshold, tuned with
// `npm run eval:retrieval` (see NOTES.md). bge-m3: every threshold from 0.40 to 0.60 scored 10/10 found and 2/2
// abstained on the question set; 0.5 sits in the middle of that safe band, away from both edges.
export const THRESHOLDS = { "bge-m3": 0.5, test: 0.2 } as const;
export type EmbedderName = keyof typeof THRESHOLDS;

export type Passage = { line: number; content: string };

// One passage per numbered rule ("1. ...", "2) ..."), keeping the line it sits on in the document, so an
// answer can cite "discounts, line 5". A document with no numbered rules gets one passage per non-empty line.
// Headings ("# Discounts") are the title, not a passage.
export function splitIntoPassages(text: string): { title: string; passages: Passage[] } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = lines.find((l) => /^#\s+\S/.test(l))?.replace(/^#\s+/, "").trim() ?? "";
  const numbered = lines.some((l) => /^\s*\d+[.)]\s+\S/.test(l));
  const passages: Passage[] = [];
  lines.forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith("#")) return;
    if (numbered && !/^\d+[.)]\s+\S/.test(l)) return;
    passages.push({ line: i + 1, content: l });
  });
  return { title, passages };
}

// A deterministic stand-in for the real model, for unit tests and CI: no network, no Cloudflare login,
// and the same text always gives the same vector. It is a hashed bag of words (with crude stemming),
// so it only matches shared words, never meaning. Good enough to test the plumbing and to catch regressions.
const STOP = new Set("a an the and or of to for on in at by is are be can may must with without any all our we you your what how do does i it its this that than up per".split(" "));
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, "");
export function testEmbed(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (STOP.has(word)) continue;
    let h = 2166136261; // FNV-1a
    for (const ch of stem(word)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[(h >>> 0) % DIMS] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export function checkDims(vectors: number[][], expected: number) {
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMS) throw new Error(`Embedding ${i} has ${v?.length} numbers, expected ${DIMS}`);
  });
  if (vectors.length !== expected) throw new Error(`Got ${vectors.length} embeddings for ${expected} texts`);
}

// pgvector's text form: '[0.1,0.2,...]'. Sent as a parameter and cast with $n::vector.
export const toVector = (v: number[]) => `[${v.join(",")}]`;

export const cosine = (a: number[], b: number[]) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na * nb) || 1);
};
