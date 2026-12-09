// migrate() runs on every web boot, and a plain CREATE INDEX on `jobs` (22M rows in production)
// blocks every write to the table until it finishes. When the API and worker moved onto main
// (December 2026), main's schema declared three indexes production did not have, so the first
// boot would have built them inline. They were redundant and were removed.
//
// This pins the set of jobs indexes migrate() may declare to ones that already exist in
// production, so the boot-time IF NOT EXISTS is a no-op there. A NEW index on jobs must be built
// online (CREATE INDEX CONCURRENTLY, outside migrate(), statement_timeout off) as a reviewed
// migration, and only then added to this list.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ALREADY_IN_PRODUCTION = [
  'idx_jobs_absent_syncs', 'idx_jobs_active_fs_loc', 'idx_jobs_active_posted_ats', 'idx_jobs_ats_active',
  'idx_jobs_company_id', 'idx_jobs_emptype_active', 'idx_jobs_experience', 'idx_jobs_first_seen',
  'idx_jobs_index_dirty', 'idx_jobs_is_remote', 'idx_jobs_isremote_all_active', 'idx_jobs_last_checked',
  'idx_jobs_location', 'idx_jobs_location_active', 'idx_jobs_location_trgm', 'idx_jobs_remote_worldwide',
  'idx_jobs_removed_at', 'idx_jobs_salary_annual', 'idx_jobs_search', 'idx_jobs_visa', 'idx_jobs_workplace_active',
];

test('migrate() declares no jobs index that production would have to build on boot', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/db/schema.js'), 'utf8');
  const declared = [...src.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+jobs\b/gi)]
    .map((m) => m[1]);
  const unknown = [...new Set(declared)].filter((n) => !ALREADY_IN_PRODUCTION.includes(n));
  assert.deepEqual(unknown, [],
    `new index(es) on jobs in schema.js: ${unknown.join(', ')}. Build them CONCURRENTLY in production first, then list them here.`);
});
