-- Stop role_category changes from re-queueing jobs for the search index.
--
-- When the crawler moved onto main (2026-12-04) it began writing role_category on every upsert.
-- 89% of live jobs had none, so every crawled job changed and the trigger queued it: the outbox
-- grew ~2 minutes of lag every 5 minutes (246k rows, oldest 13 min at 12:18 UTC), delaying new
-- jobs and removals in search. Nothing reads role_category from the index (no API filter, not in
-- /api/facets), so the re-index bought nothing. It stays in Postgres; it can be added to the
-- index later with a paced backfill. src/db/schema.js carries the same definition, because the
-- API re-runs it on boot.
CREATE OR REPLACE FUNCTION jobs_mark_index_dirty() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.index_dirty_at := NOW();
    RETURN NEW;
  END IF;
  IF (NEW.title, NEW.location, NEW.company_id, NEW.ats, NEW.department,
      NEW.workplace_type, NEW.employment_type, NEW.experience_level,
      NEW.visa_sponsorship, NEW.is_remote, NEW.remote_worldwide,
      NEW.salary_min, NEW.salary_max, NEW.url,
      NEW.posted_at, NEW.removed_at)
     IS DISTINCT FROM
     (OLD.title, OLD.location, OLD.company_id, OLD.ats, OLD.department,
      OLD.workplace_type, OLD.employment_type, OLD.experience_level,
      OLD.visa_sponsorship, OLD.is_remote, OLD.remote_worldwide,
      OLD.salary_min, OLD.salary_max, OLD.url,
      OLD.posted_at, OLD.removed_at)
  THEN
    NEW.index_dirty_at := NOW();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
