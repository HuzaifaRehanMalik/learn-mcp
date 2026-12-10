# LEARN.md: Step 08, Search by Meaning with pgvector (your study note)

Each section first says **what the README says** (with its section name), then **explains it simply**, then **points to the code**. Numbers from the real run (scores, threshold, EXPLAIN, cost) are in `NOTES.md`.

---

## 0. The big picture in one paragraph

**README ("Why this step matters"):** *"Retrieval that cites its source lets a person check the answer in seconds, and abstaining when nothing fits turns 'a confident wrong answer' into 'the policies don't cover this, ask your manager'."*

**Simply:** customers ask questions their tables can't answer ("can I give 15% to a new customer?"). The answer is in a **policy document**, written in different words. Step 08 lets the server find the right rule **by meaning**, return it **with its document and line**, and say **"not covered"** when nothing is close enough. It all lives in the same Neon database, under the same row-level security as the orders, so search adds no new way to leak another company's data.

Three promises to remember: **cite**, **abstain**, **measure**.

---

## 1. Search by words versus search by meaning (Outline 1)

**README ("Why this technology"):** *"Searching for the same words misses most of these, because people don't use the policy's exact words."*

**Simply:**

| Question | Policy text | Word search | Meaning search |
|---|---|---|---|
| "Can I knock 12% off?" | "Sales staff may give up to 15% discount" | misses ("knock off" ≠ "discount") | finds it |
| "SKU-4471-B" | product code | finds it | often misses (codes have no "meaning") |

So meaning search is the default for questions in people's own words, and word search (Postgres full-text, `tsvector`) is the tool for **codes, SKUs and names**. Using both and merging is **hybrid search**. The README says add it **only if the question set shows it helps**. Our sample data has no product codes, so we measured and skipped it (see NOTES.md).

---

## 2. Passages, embeddings and pgvector on Neon (Outline 2)

**README ("Key concepts"):** *"Passage: One short piece of a document, such as one rule, stored as one row with its document and line number. Embedding: A list of numbers a model makes from text, so that texts with similar meaning get similar numbers."*

**Simply:**

- A **passage** is one rule. Not a page, not 2,000 characters: **one rule**, so a match is something you can cite and nothing gets blended (Practice Q11).
- An **embedding** is a list of 1,024 numbers. Think of it as an arrow in a 1,024-direction space. Texts that mean the same thing point the same way.
- **pgvector** adds a `vector(1024)` column type to Postgres and the `<=>` operator (cosine distance).

**In your code:**

- `db/migrations/007_pgvector_policies.sql`: `CREATE EXTENSION vector`, tables `policy_documents` and `policy_passages (org_id, document_id, line, content, embedding vector(1024))`, `products.description` + `description_embedding`. The company is in every key, and RLS is forced exactly as in Step 06.
- `src/retrieval.ts → splitIntoPassages()`: one passage per numbered line, keeping the **line number in the file**, so "discounts, line 3" means line 3 of `policies/company-a/discounts.md`.

**Dimensions must match** (Practice Q8): a `vector(768)` column refuses a 1,024-number vector. Inserts fail; nothing is truncated or padded. `checkDims()` fails loudly before Postgres even sees it.

---

## 3. Embedding with Workers AI, and a test embedder (Outline 3)

**README (Build prompt 4):** *"Add the AI binding ... and an embed() helper that calls @cf/baai/bge-m3 and fails loudly unless every vector has 1,024 numbers. Add a deterministic test embedder ... so unit tests and CI need no network."*

**Simply:**

- **In the Worker:** `wrangler.jsonc` has `"ai": { "binding": "AI" }`, and `src/embed.ts` calls `env.AI.run("@cf/baai/bge-m3", { text: [...] })`. No API key: the binding is the permission (Practice Q14).
- **In tests:** `vitest.config.ts` sets `EMBEDDER: "test"`. `testEmbed()` is a hashed bag of words: same text gives the same vector, no network. It only matches **shared words**, never meaning, so it has its own lower threshold (0.2). It tests the plumbing, not the model.
- **On your PC (the embed script):** the README suggests a Workers AI API token. We did it more simply: `scripts/embedder.mjs` uses Wrangler's `getPlatformProxy()` with a tiny config that has only the AI binding (`wrangler.embed.jsonc`), so it uses your **existing `wrangler login`**. No token to create, store or leak.

**Why the question and the passages must use the same model** (Practice Q1): each model invents its own "space". An arrow from model A and an arrow from model B are not comparable, even if both have 1,024 numbers. Results would look random.

---

## 4. Tenant-scoped search under row-level security (Outline 4)

**README (Build prompt 5):** *"find the three nearest passages for the signed-in company only (inside the step 6 transaction with the company set, never from tool input)."*

**Simply:** nothing new to invent. `search_sales_policy` runs inside `forTenant(env, who, ...)` from Step 06/07:

1. the tenant router picks the database (shared, or the dedicated `enterprise` database),
2. `set_config('app.tenant_id', <company from the token>, true)`,
3. the query runs as `sales_connector`, which **cannot** bypass RLS.

So even if the SQL forgot `WHERE org_id = $1`, Postgres would still hide other companies' passages. If a search ever returns another company's passage, the bug is a query outside the transaction or a role that bypasses RLS (Practice Q4), never "the embeddings were too similar".

**Proof:** `test/policy.test.ts` asks company A and company B the same question and checks each gets only its own rule (A: 15% limit, B: 10% limit). `test/matrix.test.ts` adds the new tables to the RLS matrix.

---

## 5. Citations, the threshold and abstaining (Outline 5)

**README ("Key concepts"):** *"Threshold and abstain: The lowest similarity the search accepts. Below it, the tool says it found nothing close enough."*

**Simply:**

- `<=>` gives a **distance**: 0 = same direction, 2 = opposite. **Smaller is closer** (Practice Q12). We show `similarity = 1 - distance` because "higher is better" is easier for people.
- The tool keeps only passages with similarity ≥ the threshold. If none survive, it returns `abstained: true` and a message: *"The company's sales policies don't cover this. Tell the user so, and don't answer from general knowledge."* (Practice Q2.)
- Every passage comes back as `[discounts, line 3] (similarity 0.71) 3. Sales staff may ...`. The tool description tells the model to cite `(document, line N)` (Practice Q6).

**How the threshold was chosen** (Practice Q13): not by trying three questions. `npm run eval:retrieval` prints a **sweep**: for each threshold, how many answerable questions were found and how many off-topic ones abstained. Pick the value that keeps both high. The chosen number and why are in NOTES.md.

---

## 6. Products by meaning, and when to add search by words (Outline 6)

**README (Build prompt 5):** *"Add find_products, which searches product descriptions by meaning for the company."*

**Simply:** migration 007 gave each sample product one plain sentence ("A stapler that binds up to 25 sheets..."). `npm run embed` stores its vector in `products.description_embedding`. `find_products("something to keep papers together")` finds the stapler and binder clips even though no word matches.

**Search by words:** worth adding when users type **exact codes or names**. Our products have names, not codes, so the question set had nothing for words to win on. Decision: skip, and write down how you'd add it (a `tsvector` column + GIN index, run both searches, merge by rank) and prove it with new code questions in the set first (Practice Q5, Q15).

---

## 7. Measuring retrieval with a question set in CI (Outline 7)

**README ("What you will build"):** *"evals/retrieval.json: twelve questions, six per company (five the policies answer and one they don't), each with the expected document and line or abstain."*

**Simply:** a demo that "looks fine" proves nothing (Practice Q3). The question set is a fixed exam for the search:

- **found in the top three:** the expected (document, line) is among the 3 results that pass the threshold;
- **abstained correctly:** for the off-topic question, nothing passes.

`evals/retrieval.json` also holds a **baseline** for each embedder. `scripts/eval-retrieval.mjs` exits 1 if a number drops, and `test/retrieval-eval.test.ts` runs the same set (with the test embedder) inside `npm test`, so CI fails before a user sees a wrong citation. Checking the **exact line** is what catches a citation that points at the wrong rule (Practice Q10).

---

## 8. Indexes, EXPLAIN and cost (Outline 8)

**README ("Key concepts"):** *"Vector index (HNSW): An index that finds near neighbours fast on large tables, at the cost of exactness. Check with EXPLAIN whether it is used."*

**Simply:**

- Without an index, Postgres compares the question with **every** passage (a sequential scan). With ~30 passages that takes well under a millisecond and is **exact**.
- **HNSW** (`008_vector_indexes.sql`, `vector_cosine_ops`) is a "map of shortcuts" between vectors. On big tables (tens of thousands of rows and up) it's much faster, but **approximate**: it may miss the true nearest neighbour.
- At our size the planner rightly ignores the index. Don't force it (Practice Q9). The index is there so it kicks in by itself when a company loads thousands of rules.
- Also: an approximate index scans first and filters after, so with RLS and many companies you'd raise `hnsw.ef_search` or partition. That's a "later" problem.

**Cost:** storage is about 4 KB per passage (1,024 × 4 bytes) plus the text. Workers AI charges per input token for bge-m3, with a daily free allowance. The worked numbers are in NOTES.md.

---

## 9. Testing in Claude and ChatGPT (Outline 9)

**README (Build prompt 8):** *"a policy question in the user's own words, a question the policies don't answer (it must abstain), a product search by meaning, and the same question asked by each company getting each company's own rule."*

Prompts to try (first company in Claude, second company in ChatGPT):

1. "Can I knock 12 percent off for a loyal customer without asking my manager?" → cites `discounts`, a line number.
2. "What's our policy on employee parking?" → abstains, says the policies don't cover it.
3. "Do we sell anything to keep papers together?" → `find_products`.
4. Ask "What's the most discount I can give without approval?" in **both** apps → 15% in one company, 10% in the other.

---

## Glossary (one line each)

- **Passage**: one rule, one row, with its document and line.
- **Embedding / vector**: 1,024 numbers describing what a text means.
- **Cosine distance `<=>`**: how far two arrows point apart; smaller is closer.
- **Similarity**: `1 - distance`; higher is closer.
- **Threshold**: the minimum similarity; below it, abstain.
- **Abstain**: return nothing and say "not covered", instead of the nearest wrong rule.
- **Question set / eval**: fixed questions with expected answers, run on every change.
- **HNSW**: approximate vector index; fast on big tables, unnecessary on small ones.
- **Hybrid search**: words + meaning, merged; only when measured to help.

## Self-check (answer without looking)

1. Why one passage per rule instead of fixed 2,000-character chunks?
2. What breaks if the column is `vector(768)` and the model returns 1,024 numbers?
3. Which two things together guarantee company A never sees company B's passages?
4. Distance 0.12 vs 0.47: which is closer?
5. How did we pick the threshold, and where is the number recorded?
6. Why does the planner ignore the HNSW index today, and when will it start using it?
7. Why does CI use a test embedder, and what can it **not** test?
