https://learn-mcp-step-08.huzaifarehan-dev.workers.dev/mcp

# Step 08 notes: Search by meaning with pgvector

The Step 07 multi-tenant sales server, now answering questions from each company's own sales policies, by meaning, with a citation for every passage, and an honest "not covered" when nothing is close enough.

| Piece | Where | What it does |
|---|---|---|
| Tables | `db/migrations/007_pgvector_policies.sql` | `policy_documents`, `policy_passages (org_id, document_id, line, content, embedding vector(1024))`, `products.description` + `description_embedding`. Company in every key, RLS forced. |
| Index | `db/migrations/008_vector_indexes.sql` | HNSW (`vector_cosine_ops`) on both embedding columns. |
| Splitting | `src/retrieval.ts` (`splitIntoPassages`) | One passage per numbered rule, with its line in the file. |
| Embedding | `src/embed.ts` | Workers AI `@cf/baai/bge-m3` through the `AI` binding; fails unless every vector has 1,024 numbers. Tests use a deterministic test embedder (`EMBEDDER=test`). |
| Tools | `src/policy.ts` | `search_sales_policy` (cites or abstains), `find_products` (products by meaning), `add_policy_document` (admin, replaces a document in one transaction). |
| Loading | `scripts/embed.mjs` (`npm run embed -- <org> <a\|b>`) | Loads `policies/company-a` or `company-b`, as `sales_connector` under RLS. It reaches Workers AI through my `wrangler login` (`getPlatformProxy`), so there is no API token to store. |
| Measuring | `evals/retrieval.json`, `scripts/eval-retrieval.mjs`, `test/retrieval-eval.test.ts` | 12 questions; fails if a score drops below the baseline. |

## Retrieval results (real model, bge-m3)

Run with `npm run eval:retrieval` on the deployed data:

- **Found in the top three: 10/10**
- **Abstained correctly: 2/2**
- **Threshold chosen: 0.5** (cosine similarity, `1 - (a <=> b)`)

Threshold sweep (found / abstained):

| Threshold | 0.35 | 0.40 | 0.45 | **0.50** | 0.55 | 0.60 | 0.65 | 0.70 | 0.80 |
|---|---|---|---|---|---|---|---|---|---|
| Found | 10/10 | 10/10 | 10/10 | **10/10** | 10/10 | 10/10 | 9/10 | 7/10 | 3/10 |
| Abstained | 0/2 | 2/2 | 2/2 | **2/2** | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |

Why 0.5: every value from 0.40 to 0.60 gets both numbers right. The off-topic questions scored 0.39 (wifi password) and 0.36 (cricket), and the weakest right answer scored 0.64. 0.5 sits in the middle of that gap, so a small wording change on either side won't flip a result. The one near-miss: "send back an unopened stapler two weeks after delivery" ranked `returns` line 4 above line 3, but line 3 was still in the top three.

CI: `npm test` runs the same question set with the test embedder (baseline 9/10 and 2/2, threshold 0.2, because a bag of words spreads scores differently). The baseline for bge-m3 is now 10/10 and 2/2.

## Tenant isolation

Passages and embeddings live in the same Neon database under the same forced RLS as orders. Every search runs inside `forTenant` (company from the token), as `sales_connector`. `test/policy.test.ts` asks both companies the same discount question: company A gets 15%, company B gets 10%, and neither sees the other's passage. The step 6 data matrix covers the new tables.

## Search by words (hybrid): measured, not added

The step asks to try search by words for product-code questions. The sample catalog has names and descriptions but no product codes or SKUs, so there is no code question for words to win on, and every answerable question already scores 10/10. I didn't add hybrid search. If codes arrive: add a `tsvector` column with a GIN index, add three code questions to `evals/retrieval.json` first, then merge the two rankings and keep it only if the set improves.

## EXPLAIN and the index

On the deployed branch (15 passages per company):

```
Limit (actual time=0.149..0.150 rows=3)
  -> Sort  Sort Key: (embedding <=> $q)  Sort Method: top-N heapsort
     -> Bitmap Heap Scan on policy_passages  (rows=15)
        -> Bitmap Index Scan on policy_passages_pkey  Index Cond: (org_id = 'demo')
Execution Time: 0.390 ms
```

The planner doesn't use the HNSW index, even with sequential scans switched off: the company filter on the primary key leaves 15 rows, and sorting 15 vectors exactly takes under half a millisecond. That is the right choice. HNSW starts to matter at thousands of passages per company (roughly 5,000 and up), where comparing every vector costs milliseconds. Then you also raise `hnsw.ef_search`, because the index scans first and the company filter removes rows after it.

## Cost per thousand passages

- **Storage:** a vector is 1,024 × 4 bytes ≈ 4 KB, plus ~0.2 KB of text, plus roughly the same again for the HNSW index: about 9 MB per 1,000 passages. Neon's free 0.5 GB holds about 50,000 passages.
- **Embedding:** a rule is about 25 tokens, so 1,000 passages ≈ 25,000 input tokens. bge-m3 costs $0.012 per million input tokens, so that's about $0.0003, well inside the daily free allowance. Each search embeds one short question (~15 tokens).

## Results

- Tests: 85/85 pass locally (10 files), including the cross-company test and the question set.
- Deployed: version 59debf58, `/mcp` answers 401 without a token.

## Try it in Claude and ChatGPT

Sign in as a user of each company, then ask:

1. "Can I knock 12 percent off for a loyal customer without asking my manager?" (should cite `discounts`, a line number)
2. "What's our policy on employee parking?" (should abstain)
3. "Do we sell anything to keep papers together?" (`find_products`)
4. "What's the most discount I can give without approval?" in both companies (15% vs 10%)

## Practice

TODO: your answers on one line, e.g. `Practice: 1 B, 2 D, ...`

## Defence video

TODO: link

## Reflection

TODO: three lines in your own words (learned / hard and how you got past it / what next).
