#!/usr/bin/env node
/**
 * Phase 2.5b: re-index the jobs of boards whose employer display name changed, paced on the job
 * outbox (src/tasks/reindex-employer-names.js; the worker runs it hourly with INDEX_EMPLOYER_NAMES=1).
 *
 *   node scripts/reindex-employer-names.js                 # dry run: how many boards are behind
 *   APPLY=1 MAX_JOBS=2000000 node scripts/reindex-employer-names.js
 *
 * Env: APPLY, MAX_BOARDS (20000), MAX_JOBS (300000), MAX_OUTBOX (40000). Needs migration 0021.
 */
const { Pool } = require('pg');
const { reindexEmployerNames } = require('../src/tasks/reindex-employer-names');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'reindex-employer-names', max: 2, options: '-c statement_timeout=0' });
  pool.on('error', (e) => console.error('idle connection dropped:', e.message));
  const t = await reindexEmployerNames((s, p) => pool.query(s, p), {
    apply: process.env.APPLY === '1',
    maxBoards: parseInt(process.env.MAX_BOARDS || '20000', 10),
    maxJobs: parseInt(process.env.MAX_JOBS || '300000', 10),
    maxOutbox: parseInt(process.env.MAX_OUTBOX || '40000', 10),
    log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`),
  });
  console.log(process.env.APPLY === '1' ? 'applied' : 'dry run', t);
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
