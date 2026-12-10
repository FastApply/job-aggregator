-- migrate:no-transaction
-- Find the jobs that share a description (migrations/0022), so one stored enrichment result is
-- applied to all of them and new jobs with an already-enriched text are not sent to the LLM again.
-- Partial: empty until the enrichment scripts first fill jobs.description_sha1.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_description_sha1 ON jobs (description_sha1) WHERE description_sha1 IS NOT NULL;
