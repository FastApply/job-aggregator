-- migrate:no-transaction
-- Freshness, Phase 1.6: the marked set (migrations/0013), for the marker's un-mark pass, the quality
-- report and spot checks. Small and partial: only rows the marker writes enter it, so crawl updates
-- of unmarked rows never touch it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_unverified ON jobs (ats) WHERE unverified_at IS NOT NULL AND removed_at IS NULL;
