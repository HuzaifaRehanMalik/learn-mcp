-- 008 (step 8): HNSW indexes for nearest-neighbour search by cosine distance (<=>).
-- At a few dozen passages per company Postgres ignores them (a sequential scan is cheaper; see NOTES.md,
-- "EXPLAIN"). They start to matter at tens of thousands of rows. HNSW is approximate: fast, not exact.
CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
