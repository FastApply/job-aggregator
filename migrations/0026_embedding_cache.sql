-- Embeddings already computed, keyed by model and text, so the hourly vocabulary pass
-- (src/enrich/build-skills.js via src/tasks/enrich-new-jobs.js) embeds only names it has not seen:
-- without it every run re-embedded the 13,939 ESCO skills (>10 minutes, 2026-12-10 trial).
-- ~14k ESCO documents plus new skill names, 512-dimension vectors: tens of MB.
CREATE TABLE IF NOT EXISTS embedding_cache (
  model       text NOT NULL,
  text_sha1   text NOT NULL,
  dims        smallint NOT NULL,
  vector      real[] NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model, text_sha1, dims)
);
