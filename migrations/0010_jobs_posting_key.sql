-- Job identity, Phase 1.5: jobs.posting_key = '<ats>:<lower(ats_slug)>:<external_id>'.
--
-- A posting is identified by its board (ats + slug, case-insensitive: companies are deduped on
-- (ats, lower(ats_slug)), migrations/0004) and the board's own id for it. Today a job's identity is
-- (external_id, company_id), so the same posting filed under two company rows for one board is two
-- jobs. posting_key names it once, whichever company row holds it; that is what Phase 2 (merging
-- duplicate board rows) and the eventual unique constraint are built on.
--
--   ADD COLUMN: nullable, no default: catalog-only, no table rewrite.
--   Trigger:    fills the key on INSERT, and on an UPDATE that sets company_id or external_id (a job
--               moved to another board row). One primary-key lookup on companies per row. NULL when
--               the company, its ats, its slug or the external_id is missing or empty.
--   Existing rows stay NULL until scripts/backfill-posting-key.js fills them.
--
-- The key is fixed when the row is written: a later change to companies.ats_slug (a slug repair)
-- does not rewrite it. Phase 2's merge recomputes keys for the boards it touches.
--
-- posting_key is NOT in jobs_mark_index_dirty's watched columns (migrations/0003), so filling it
-- never queues a job for re-indexing. The search index does not store it.
--
-- CREATE OR REPLACE TRIGGER (PG14+): idempotent without a DROP. Takes a SHARE ROW EXCLUSIVE lock
-- on jobs for the moment of the commit; the default 5s lock_timeout makes it fail fast if a long
-- query holds the table.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS posting_key text;

CREATE OR REPLACE FUNCTION jobs_set_posting_key() RETURNS trigger AS $$
BEGIN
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

CREATE OR REPLACE TRIGGER trig_jobs_posting_key
  BEFORE INSERT OR UPDATE OF company_id, external_id ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_set_posting_key();
