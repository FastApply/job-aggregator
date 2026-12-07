-- migrate:no-transaction
-- The rows merged into each main board (migrations/0015): read by every sync of a merged board
-- (src/db/repositories/jobs.js counts a board's crawled sources) and by the unverified pass.
-- Partial: empty until scripts/merge-duplicate-boards.js runs, ~25k rows after.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_companies_canonical ON companies (canonical_id) WHERE canonical_id IS NOT NULL;
