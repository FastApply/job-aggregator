-- Job identity: a job revived after removal gets its posting_key.
--
-- 0010's trigger fills posting_key on INSERT and when company_id or external_id change. The
-- backfill (scripts/backfill-posting-key.js) filled live rows only, so a removed job keeps a NULL key,
-- and when a crawl finds it again the upsert sets removed_at = NULL without touching either column:
-- the job is live again with no key. Seen on production 2026-12-06: ~150 live NULL keys within an
-- hour of the backfill, all revived rows (absent_3_syncs and older removals coming back).
--
-- Firing on removed_at as well covers revival (and removal, which costs one primary-key lookup on
-- companies and writes the same key). The function is unchanged.
--
-- Rows revived before this migration: fill them once by hand, outside a migration (a scan of jobs
-- inside this transaction would block writes for its whole length while it holds the trigger lock):
--   UPDATE jobs SET external_id = external_id WHERE removed_at IS NULL AND posting_key IS NULL;
CREATE OR REPLACE TRIGGER trig_jobs_posting_key
  BEFORE INSERT OR UPDATE OF company_id, external_id, removed_at ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_set_posting_key();
