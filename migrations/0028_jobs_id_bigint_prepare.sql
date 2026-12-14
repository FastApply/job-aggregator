-- jobs.id -> bigint, step 1 of the online column swap (docs/design/jobs-id-bigint.md, option A).
--
-- jobs.id is int4 and its sequence stood at 2,098,428,018 of 2,147,483,647 on 2026-12-14. This adds a
-- bigint shadow column that every NEW row fills from its id; scripts/jobs-id-bigint.js then backfills
-- the existing rows, builds the indexes, and swaps the columns in one short transaction.
--
-- Every statement here is catalog-only and quick:
--   * The sequence becomes bigint. Its MAXVALUE was int4's maximum, so Postgres raises it to int8's.
--     The column stays int4 until the swap, so nothing changes for inserts until then.
--   * id_big is nullable with no default: adding it does not rewrite the table.
--   * The trigger copies id into id_big on INSERT only. id is never updated, so UPDATEs need nothing,
--     and the backfill's own UPDATEs are not slowed by it.
-- Safe to apply at any time, before or long before the backfill. Undo (before the swap):
--   DROP TRIGGER trig_jobs_id_big ON jobs; DROP FUNCTION jobs_copy_id_big(); ALTER TABLE jobs DROP COLUMN id_big;
ALTER SEQUENCE jobs_id_seq AS bigint;

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS id_big bigint;

CREATE OR REPLACE FUNCTION jobs_copy_id_big() RETURNS trigger AS $$
BEGIN
  NEW.id_big := NEW.id;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trig_jobs_id_big
  BEFORE INSERT ON jobs
  FOR EACH ROW
  EXECUTE FUNCTION jobs_copy_id_big();
