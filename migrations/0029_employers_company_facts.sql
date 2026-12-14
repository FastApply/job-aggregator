-- Company facts on the employer (owner's decision 2026-12-14): besides name, website and logo, the
-- four facts that several job boards carry. Filled by scripts/enrich-employers-from-boards.js, only
-- where empty, each with the board it came from (*_source), as name/domain/logo already are
-- (migrations/0017). Normalised by src/utils/company-facts.js.
--
--   size_bucket        LinkedIn's employee buckets: '1-10' ... '10,001+'
--   headcount          an exact employee count, where a source gives one
--   industry           LinkedIn-style industry name ("Software Development")
--   h1b_sponsor        true: the company sponsors H-1B (stated, or a posting offered it);
--                      false only from a company-level answer
--   funding_stage      as the source writes it ("Series B", "IPO", "Seed")
--   funding_total_usd  total raised, USD
--
-- employers is small (one row per employer); nullable columns with no default are catalog-only.
ALTER TABLE employers ADD COLUMN IF NOT EXISTS size_bucket text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS size_source text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS headcount integer;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS industry text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS industry_source text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS h1b_sponsor boolean;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS h1b_source text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS funding_stage text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS funding_total_usd bigint;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS funding_source text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS facts_at timestamptz;
