import { checkDims, MODEL, testEmbed, THRESHOLDS, type EmbedderName } from "./retrieval";

// Which embedder this Worker uses. Production: the real model. Tests set EMBEDDER="test" (vitest.config.ts),
// so they need no network and no Cloudflare login. The question and the passages MUST use the same one.
export const embedderName = (env: Env): EmbedderName => ((env as { EMBEDDER?: string }).EMBEDDER === "test" ? "test" : "bge-m3");
export const thresholdFor = (env: Env) => THRESHOLDS[embedderName(env)];

// Embeds texts and fails loudly unless every vector has exactly 1,024 numbers.
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  let vectors: number[][];
  if (embedderName(env) === "test") vectors = texts.map(testEmbed);
  else vectors = ((await env.AI.run(MODEL, { text: texts })) as { data: number[][] }).data;
  checkDims(vectors, texts.length);
  return vectors;
}
