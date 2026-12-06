-- Freshness, Phase 1.6: search hides a job no crawl has confirmed for UNVERIFIED_AFTER_DAYS (7).
--
-- jobs.unverified_at is set by src/tasks/mark-unverified.js on live jobs whose last_seen_at is older
-- than the window (platforms in UNVERIFIED_EXEMPT_ATS excepted: Workday while its crawls are
-- throttled). The search sync treats a marked job like a removed one (deleted from the index) and the
-- API's Postgres paths filter it out. Nothing is deleted: the job stays live in the table.
--
-- The moment a crawl sees the job again (last_seen_at moves forward), the trigger below clears the
-- mark and queues the job for re-indexing, so it is back in search within one sync tick. The WHEN
-- clause keeps it free for the ~99% of crawl updates that touch an unmarked row.
--
-- The marker sets index_dirty_at itself; unverified_at is not added to jobs_mark_index_dirty's
-- watched columns (migrations/0003), so that function is not redefined here.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS unverified_at timestamptz;

CREATE OR REPLACE FUNCTION jobs_clear_unverified() RETURNS trigger AS $$
BEGIN
  NEW.unverified_at := NULL;
  NEW.index_dirty_at := NOW();
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trig_jobs_clear_unverified
  BEFORE UPDATE OF last_seen_at ON jobs
  FOR EACH ROW
  WHEN (OLD.unverified_at IS NOT NULL AND NEW.last_seen_at > OLD.last_seen_at)
  EXECUTE FUNCTION jobs_clear_unverified();
