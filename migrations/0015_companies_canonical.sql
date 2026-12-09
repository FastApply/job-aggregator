-- Phase 2.1, one row per posting: board rows that are the same board point at one main row.
--
-- One board was often stored as several company rows (Johnson & Johnson's Workday tenant: 8 rows,
-- one per site, locale and pod), and each row's crawl filed the board's postings under its own
-- company_id: 745,643 live postings on 1.91M rows on 2026-12-06, and search showed the copies.
--
-- companies.canonical_id: NULL on a main board (and on every board that was never merged); on a
-- merged row, the id of its main board. scripts/merge-duplicate-boards.js sets it and moves or
-- retires the rows' jobs. A merged row stays: on platforms where one board has several sites
-- (Workday) it keeps being crawled as a source of the main board; elsewhere it is set to
-- status 'merged' and no longer crawled.
--
-- jobs_set_posting_key (0010, 0012) now also files a job written under a merged row under its main
-- board, so every writer (crawler, worker queue, demand crawl, promoter) lands on the main row
-- without knowing about merges. It runs BEFORE INSERT, so INSERT ... ON CONFLICT (external_id,
-- company_id) sees the main board's id and updates the main row instead of inserting a copy.
-- The key is computed from the main board's ats and slug. One extra primary-key lookup, only for a
-- row filed under a merged board.
--
--   ADD COLUMN: nullable, no default: catalog-only. Its index is 0016 (CONCURRENTLY).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS canonical_id integer;

CREATE OR REPLACE FUNCTION jobs_set_posting_key() RETURNS trigger AS $$
DECLARE
  main_id integer;
BEGIN
  -- Only a new row, or a row being moved to another board, is redirected. An update that just
  -- retires or revives a row of a merged board (removed_at) must leave it where it is: moving it
  -- would collide with the main board's own row for the posting.
  IF TG_OP = 'INSERT' OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    SELECT c.canonical_id INTO main_id FROM companies c WHERE c.id = NEW.company_id;
    IF main_id IS NOT NULL THEN
      NEW.company_id := main_id;
    END IF;
  END IF;
  IF coalesce(NEW.external_id, '') = '' THEN
    NEW.posting_key := NULL;
    RETURN NEW;
  END IF;
  -- No matching company (or no ats/slug) selects no row, which sets posting_key to NULL.
  SELECT c.ats || ':' || lower(c.ats_slug) || ':' || NEW.external_id
    INTO NEW.posting_key
    FROM companies c
   WHERE c.id = NEW.company_id AND c.ats <> '' AND c.ats_slug <> '';
  RETURN NEW;
END $$ LANGUAGE plpgsql;
