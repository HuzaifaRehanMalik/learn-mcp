// The embedder the Node scripts use: the real bge-m3 model, or the deterministic test embedder (EMBEDDER=test).
// The real model is reached through Wrangler's own login (getPlatformProxy with an AI-only config), so there
// is no API token to create or store. Same model as the Worker: a question and its passages must share one.
import { fileURLToPath } from "node:url";
import { checkDims, MODEL, testEmbed } from "../src/retrieval.ts";

export async function getEmbedder() {
  if (process.env.EMBEDDER === "test") {
    return { name: "test", embed: async (texts) => texts.map(testEmbed), dispose: async () => {} };
  }
  const { getPlatformProxy } = await import("wrangler");
  const configPath = fileURLToPath(new URL("../wrangler.embed.jsonc", import.meta.url));
  const { env, dispose } = await getPlatformProxy({ configPath, persist: false });
  return {
    name: "bge-m3",
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += 50) { // small batches keep each call well under the model's limits
        const batch = texts.slice(i, i + 50);
        const { data } = await env.AI.run(MODEL, { text: batch });
        checkDims(data, batch.length);
        out.push(...data);
      }
      return out;
    },
    dispose,
  };
}
