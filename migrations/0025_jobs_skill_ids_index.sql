-- migrate:no-transaction
-- The skills filter on the Postgres search path (jobs.skill_ids && ...). Partial: only enriched
-- jobs carry skill ids, so the index stays small. The search index serves the filter normally;
-- this covers the Postgres fallback.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_skill_ids ON jobs USING gin (skill_ids) WHERE skill_ids IS NOT NULL;
