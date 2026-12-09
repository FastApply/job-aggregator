-- What each crawl of a board actually did (scripts/crawl-companies-local.js, outcomeUpdate).
--
-- last_synced_at is bumped when a board is CLAIMED, so it says nothing about success. On
-- 2026-12-04 5,373 active Workday boards had been "synced" within two days yet returned no jobs
-- (Workday was answering 429): a throttled crawl recorded no error and an empty one cleared it.
--
--   last_crawl_at       every crawl that ran
--   last_crawl_ok_at    the last crawl that returned jobs (outcome ok or partial)
--   last_crawl_outcome  ok | partial | empty | error:<class> (throttled, timeout, http_NNN,
--                       discovery_miss, board_miss, other)
--   last_crawl_jobs     jobs the last answering crawl returned (0 for empty)
--   crawl_fail_streak   errors in a row; drives the throttled/timeout backoff, reset by ok/partial
--
-- Nullable columns and a constant default: catalog-only on PG11+, no table rewrite.
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS last_crawl_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_crawl_ok_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_crawl_outcome text,
  ADD COLUMN IF NOT EXISTS last_crawl_jobs integer,
  ADD COLUMN IF NOT EXISTS crawl_fail_streak integer NOT NULL DEFAULT 0;
