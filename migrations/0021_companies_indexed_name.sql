-- Phase 2.5b: search finds employers by their display name.
--
-- The index stores company_name = coalesce(employers.display_name, companies.company_name)
-- (src/utils/meili.js INDEX_COMPANY_SELECT). companies.indexed_name records which name the index
-- holds for a board's jobs (NULL = the board's own company_name, as before 2.5b), so
-- src/tasks/reindex-employer-names.js can find boards whose employer name changed and re-sync
-- their jobs through the paced job outbox. Not watched by companies_mark_index_dirty.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS indexed_name text;
