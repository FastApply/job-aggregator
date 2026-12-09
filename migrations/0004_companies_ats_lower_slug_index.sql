-- migrate:no-transaction
-- (ats, lower(ats_slug)) is how a board is identified everywhere that dedupes: demand-crawl's
-- per-job lookup, the promoter (scripts/promote-missing-to-prod.js), dedup-ats-duplicates.js.
-- Without this index each lookup scans the companies table.
-- Moved here from a local, uncommitted edit to src/db/schema.js on the laptop working copy;
-- schema.js is the frozen baseline. Production may already have it from that boot, hence
-- IF NOT EXISTS.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_companies_ats_lower_slug ON companies (ats, lower(ats_slug));
