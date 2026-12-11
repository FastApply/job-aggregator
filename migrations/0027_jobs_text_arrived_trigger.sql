-- A job is shown only with its text (src/utils/job-text.js, 2026-12-11): the search sync deletes a
-- job without a description from the index. The text often arrives later, from the description
-- backfill (src/tasks/backfill-descriptions.js) or a later crawl, and description is not one of
-- jobs_mark_index_dirty's watched columns (migrations/0003): watching the text itself would queue a
-- re-index every time an employer edits a word. So this trigger queues the job only when it gains or
-- loses text: NULL, '' or 'N/A' on one side and text on the other.
--
-- The WHEN clause compares lengths and short constants only, so a large TOASTed text is not read,
-- and the ~99% of crawl updates that leave the text state as it was cost one comparison.
-- CREATE OR REPLACE TRIGGER (PG14+): idempotent without a DROP. It takes a SHARE ROW EXCLUSIVE lock
-- on jobs for the moment of the commit; the default 5s lock_timeout makes it fail fast if a long
-- query holds the table.
CREATE OR REPLACE FUNCTION jobs_mark_index_dirty_now() RETURNS trigger AS $$
BEGIN
  NEW.index_dirty_at := NOW();
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trig_jobs_text_arrived
  BEFORE UPDATE OF description ON jobs
  FOR EACH ROW
  WHEN ((OLD.description IS NULL OR OLD.description IN ('', 'N/A'))
        IS DISTINCT FROM (NEW.description IS NULL OR NEW.description IN ('', 'N/A')))
  EXECUTE FUNCTION jobs_mark_index_dirty_now();
