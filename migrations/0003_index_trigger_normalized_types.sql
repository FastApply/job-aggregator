-- Compare employment_type and workplace_type by their normalized form in the index trigger.
--
-- The crawler on main normalizes both fields ("Full time" / "FULL_TIME" -> "Full-time",
-- "onsite" / "on_site" -> "Onsite"). Every crawled job's stored spelling changed once, and the
-- trigger queued each one: ~59k re-index rows every 5 minutes, search lag past 20 minutes and
-- rising, for ~6 hours until every board had been crawled (2026-12-04 12:35 UTC).
-- None of it changed a search result: the index document normalizes employment_type itself
-- (meili.js indexEmploymentType), and the workplace filter is case-insensitive and already
-- accepts both onsite spellings (jobs-search.js). So a change that only alters case or
-- separators no longer queues a re-index; a real change (Hybrid -> Remote) still does.
CREATE OR REPLACE FUNCTION jobs_mark_index_dirty() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.index_dirty_at := NOW();
    RETURN NEW;
  END IF;
  IF (NEW.title, NEW.location, NEW.company_id, NEW.ats, NEW.department,
      lower(regexp_replace(coalesce(NEW.workplace_type, ''), '[^A-Za-z]', '', 'g')),
      lower(regexp_replace(coalesce(NEW.employment_type, ''), '[^A-Za-z]', '', 'g')),
      NEW.experience_level, NEW.visa_sponsorship, NEW.is_remote, NEW.remote_worldwide,
      NEW.salary_min, NEW.salary_max, NEW.url, NEW.posted_at, NEW.removed_at)
     IS DISTINCT FROM
     (OLD.title, OLD.location, OLD.company_id, OLD.ats, OLD.department,
      lower(regexp_replace(coalesce(OLD.workplace_type, ''), '[^A-Za-z]', '', 'g')),
      lower(regexp_replace(coalesce(OLD.employment_type, ''), '[^A-Za-z]', '', 'g')),
      OLD.experience_level, OLD.visa_sponsorship, OLD.is_remote, OLD.remote_worldwide,
      OLD.salary_min, OLD.salary_max, OLD.url, OLD.posted_at, OLD.removed_at)
  THEN
    NEW.index_dirty_at := NOW();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
