#!/usr/bin/env node
/**
 * Remove the live jobs of boards we do not crawl, and keep the boards.
 *
 * Owner's rule (2026-12-05): a job is only shown if a crawler of ours keeps it fresh. A board whose
 * status is not 'active' (failed, inactive duplicate, unsupported platform) is never crawled, so
 * its jobs go stale forever: 1,031,366 live jobs on 30,485 such boards on 2026-12-05. Their jobs are
 * soft-removed (removed_at, removed_reason='board_not_crawled'); the company rows (slugs) stay, so
 * a board can be supported or revived later and the crawler brings its jobs back.
 *
 * SCOPE=direct removes the other kind of job no crawler keeps fresh: ats='direct' rows, copied from
 * aggregators (Sprout, Wonsulting, aiapply ...) because their link points at a site we cannot crawl
 * (employer career sites, ad redirects, unsupported platforms). Owner's decision 2026-12-05: remove
 * them all (1.97M live), removed_reason='direct_not_crawled'. The ingest gate no longer adds them.
 *
 *   DATABASE_URL=... node scripts/remove-jobs-on-uncrawled-boards.js                        # dry run
 *   DATABASE_URL=... APPLY=1 node scripts/remove-jobs-on-uncrawled-boards.js                # boards
 *   DATABASE_URL=... SCOPE=direct APPLY=1 node scripts/remove-jobs-on-uncrawled-boards.js   # direct jobs
 *   DATABASE_URL=... SCOPE=simplify APPLY=1 node scripts/remove-jobs-on-uncrawled-boards.js # simplify jobs
 *
 * SCOPE=simplify: ats='simplify' rows, a one-time import of Simplify's corpus (last added 2026-09-16)
 * hung off placeholder companies no crawler reads, so none was seen since. Owner's decision
 * 2026-12-06: remove them (653k live), removed_reason='simplify_not_crawled', boards kept.
 *
 * Paced on the search outbox: every removed job must also be deleted from the index, so the run
 * waits whenever jobs.index_dirty_at holds MAX_OUTBOX rows (a 1M-row burst once pushed search lag
 * to 29 minutes). Safe to stop and rerun: it only touches rows still live.
 *
 * Env: APPLY, BATCH (5000), MAX_OUTBOX (40000), POLL_MS (20000), COMPANY_CHUNK (200).
 */
const { Pool } = require('pg');

const BATCH = parseInt(process.env.BATCH || '5000', 10);
const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '40000', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
const COMPANY_CHUNK = parseInt(process.env.COMPANY_CHUNK || '200', 10);
const REASON = 'board_not_crawled';
const DIRECT_REASON = 'direct_not_crawled';

// Platforms no crawler of ours refreshes: every live job of that ats goes, in bounded batches
// (idx_jobs_ats_active covers ats WHERE removed_at IS NULL).
const ATS_SCOPES = { direct: 'direct_not_crawled', simplify: 'simplify_not_crawled' };
const removeAtsSql = (ats) => {
  if (!ATS_SCOPES[ats]) throw new Error(`unknown scope ${ats}`);
  return `
  UPDATE jobs SET removed_at = NOW(), removed_reason = '${ATS_SCOPES[ats]}'
   WHERE id IN (SELECT id FROM jobs WHERE ats = '${ats}' AND removed_at IS NULL LIMIT $1)`;
};
const REMOVE_DIRECT_SQL = removeAtsSql('direct');

async function removeAts(q, ats, { batch = BATCH, maxOutbox = MAX_OUTBOX, pollMs = POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const sql = removeAtsSql(ats);
  let removed = 0;
  for (;;) {
    await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
    const r = await q(sql, [batch]);
    removed += r.rowCount;
    if (removed % 100000 < batch) log(`  ${ats} removed ${removed.toLocaleString()}`);
    if (r.rowCount < batch) return removed;
  }
}
const removeDirect = (q, opts) => removeAts(q, 'direct', opts);

// One batch: up to `limit` live, non-direct jobs of the given boards. Selected by primary key in a
// subquery so the UPDATE stays bounded however many jobs a board holds.
const REMOVE_SQL = `
  UPDATE jobs SET removed_at = NOW(), removed_reason = '${REASON}'
   WHERE id IN (SELECT id FROM jobs
                 WHERE company_id = ANY($1::int[]) AND removed_at IS NULL AND ats <> 'direct'
                 LIMIT $2)`;

async function uncrawledBoards(q) {
  const { rows } = await q(`SELECT id, status FROM companies WHERE status <> 'active' ORDER BY id`);
  return rows;
}

async function waitForOutbox(q, { maxOutbox = MAX_OUTBOX, pollMs = POLL_MS, sleep, log }) {
  for (;;) {
    const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
    if (o.n < maxOutbox) return o.n;
    log(`  search outbox at ${o.n.toLocaleString()} (limit ${maxOutbox.toLocaleString()}), waiting`);
    await sleep(pollMs);
  }
}

/** Remove, board chunk by board chunk, batch by batch. Returns rows removed. */
async function removeAll(q, { batch = BATCH, chunk = COMPANY_CHUNK, maxOutbox = MAX_OUTBOX, pollMs = POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const boards = await uncrawledBoards(q);
  let removed = 0;
  for (let i = 0; i < boards.length; i += chunk) {
    const ids = boards.slice(i, i + chunk).map((b) => b.id);
    for (;;) {
      await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
      const r = await q(REMOVE_SQL, [ids, batch]);
      removed += r.rowCount;
      if (r.rowCount < batch) break;
    }
    log(`  boards ${Math.min(i + chunk, boards.length).toLocaleString()}/${boards.length.toLocaleString()}, removed ${removed.toLocaleString()}`);
  }
  return removed;
}

async function dryRun(q) {
  const { rows } = await q(`
    SELECT c.status, count(DISTINCT c.id)::int AS boards, count(j.id)::int AS jobs
      FROM companies c JOIN jobs j ON j.company_id = c.id AND j.removed_at IS NULL AND j.ats <> 'direct'
     WHERE c.status <> 'active' GROUP BY 1 ORDER BY 3 DESC`);
  return rows;
}

module.exports = { removeAll, removeDirect, removeAts, removeAtsSql, ATS_SCOPES, dryRun, uncrawledBoards, REMOVE_SQL, REMOVE_DIRECT_SQL, REASON, DIRECT_REASON };

if (require.main === module) {
  (async () => {
    if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
    const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: local ? false : { rejectUnauthorized: false } });
    const client = await pool.connect();
    try {
      await client.query('SET statement_timeout = 0');
      const q = (sql, params) => client.query(sql, params);
      const scope = process.env.SCOPE;
      if (scope) {
        if (!ATS_SCOPES[scope]) throw new Error(`SCOPE must be one of ${Object.keys(ATS_SCOPES).join(', ')}`);
        const { rows: [d] } = await q(`SELECT count(*)::int AS n FROM jobs WHERE ats = $1 AND removed_at IS NULL`, [scope]);
        console.log(`live ats='${scope}' jobs: ${d.n.toLocaleString()}`);
        if (process.env.APPLY !== '1') { console.log('\nDRY RUN: nothing removed. APPLY=1 to remove.'); return; }
        const t0 = Date.now();
        const n = await removeAts(q, scope, { log: (s) => console.log(s) });
        console.log(`\nremoved ${n.toLocaleString()} ${scope} jobs (removed_reason='${ATS_SCOPES[scope]}') in ${Math.round((Date.now() - t0) / 60000)} min.`);
        return;
      }
      const rows = await dryRun(q);
      let total = 0;
      console.log('live jobs on boards we do not crawl (direct excluded):');
      for (const r of rows) { total += r.jobs; console.log(`  ${String(r.status).padEnd(12)} ${String(r.boards).padStart(7)} boards  ${r.jobs.toLocaleString().padStart(10)} jobs`); }
      console.log(`  total ${total.toLocaleString()}`);
      if (process.env.APPLY !== '1') { console.log('\nDRY RUN: nothing removed. APPLY=1 to remove.'); return; }
      const t0 = Date.now();
      const n = await removeAll(q, { log: (s) => console.log(s) });
      console.log(`\nremoved ${n.toLocaleString()} jobs (removed_reason='${REASON}') in ${Math.round((Date.now() - t0) / 60000)} min; boards kept.`);
    } finally {
      client.release();
      await pool.end();
    }
  })().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
}
