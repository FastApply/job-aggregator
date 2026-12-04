#!/usr/bin/env node
/**
 * Free the space held by descriptions on jobs that are already retired.
 *
 * SHADOW BY DEFAULT. Nothing is written unless APPLY=1.
 *
 * WHY. Retired rows are kept on purpose — they are the only record that production decided a job
 * is dead. The promoter matches on whether a URL exists in prod at all, so deleting the row lets
 * the next sync re-insert that job from local, which still holds it live until a crawler happens
 * to re-check the board. The tombstone is load-bearing; the DESCRIPTION on it is not. Nothing
 * reads the body text of a job nobody can apply to, and it is ~90% of the row's bytes.
 *
 * Measured on prod 2026-09-19: 2,644,285 retired rows in a 51GB table, roughly 12GB of it, of
 * which the descriptions are the overwhelming majority.
 *
 * WHAT IT DOES NOT DO
 *   - No DELETE. removed_at, url, external_id, company_id and every indexed column stay, so the
 *     tombstone still blocks re-insertion and the 90-day purge still owns deletion.
 *   - No search-index churn. jobs_mark_index_dirty() only marks a row when an INDEXED column
 *     changes (title, location, url, removed_at, ...). description is not one of them, so this
 *     enqueues nothing — checked against the live trigger definition before writing this.
 *   - Nothing newer than MIN_AGE_DAYS: a recently retired job may have been retired in error, and
 *     reviving it should not mean refetching its description.
 *
 * SPACE, HONESTLY. Postgres frees the old row versions for REUSE after autovacuum; the file on
 * disk does not shrink. That stops the table growing into the plan limit, which is the actual
 * problem. Returning the space to the OS needs pg_repack or VACUUM FULL, which takes a lock and
 * is a separate decision.
 *
 *   node scripts/strip-retired-descriptions.js                 # shadow: count and size only
 *   APPLY=1 node scripts/strip-retired-descriptions.js         # write
 *   MIN_AGE_DAYS=30 APPLY=1 node scripts/...                   # be more conservative
 *
 * Env: APPLY, MIN_AGE_DAYS (7), BATCH (5000), PAUSE_MS (250), DB (defaults to prod URL file).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');

const APPLY = process.env.APPLY === '1';
const MIN_AGE_DAYS = parseInt(process.env.MIN_AGE_DAYS || '7', 10);
const BATCH = parseInt(process.env.BATCH || '5000', 10);
const PAUSE_MS = parseInt(process.env.PAUSE_MS || '250', 10);
const DB = process.env.DB || (() => {
  try { return fs.readFileSync(path.join(os.homedir(), '.fastapply-database-url'), 'utf8').trim(); }
  catch { return ''; }
})();

const n = (v) => Number(v).toLocaleString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!DB) { console.error('FATAL: no database URL'); process.exit(1); }
  // query_timeout is CLIENT side, and that is the point: statement_timeout only fires on a query
  // the server received. When this machine's route drops mid-statement the packets go nowhere and
  // the run hangs on a dead socket — this script did exactly that on 2026-09-19, sitting idle for
  // 90 minutes while looking alive. Client-side, node-postgres gives up and throws instead.
  const pool = new Pool({ connectionString: DB, ssl: DB.includes('localhost') ? false : { rejectUnauthorized: false },
    max: 2, statement_timeout: 300000, query_timeout: 360000,
    keepAlive: true, keepAliveInitialDelayMillis: 10000 });

  const { rows: [before] } = await pool.query(`
    SELECT count(*) AS rows,
           pg_size_pretty(sum(pg_column_size(description))::bigint) AS description_bytes,
           pg_size_pretty(sum(coalesce(pg_column_size(raw_data),0))::bigint) AS raw_data_bytes
      FROM jobs
     WHERE removed_at < now() - interval '${MIN_AGE_DAYS} days' AND description IS NOT NULL`);
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | retired more than ${MIN_AGE_DAYS} days ago, still carrying a description`);
  console.log(`  rows            : ${n(before.rows)}`);
  console.log(`  description size: ${before.description_bytes}`);
  console.log(`  (raw_data on the same rows: ${before.raw_data_bytes} — left alone, it is small and still used for debugging)\n`);

  if (!APPLY) {
    const { rows: [live] } = await pool.query('SELECT count(*) AS n FROM jobs WHERE removed_at IS NULL AND description IS NOT NULL');
    console.log(`  live jobs with a description (untouched): ${n(live.n)}`);
    console.log('\nSHADOW — nothing written. Re-run with APPLY=1.');
    await pool.end();
    return;
  }

  // Bounded batches: one 2.6M-row UPDATE would hold a transaction for many minutes against a table
  // the promoter and the crawlers are writing to. Small statements leave gaps for them.
  //
  // Each batch also RETRIES. This machine drops its route several times a day (ENETUNREACH,
  // ECONNRESET, read ETIMEDOUT), and without this the run dies on the first one: three separate
  // attempts on 2026-09-19 stopped at 1.53M of 2.41M rows and needed restarting by hand. The work
  // is idempotent — every batch re-selects rows that still have a description — so retrying costs
  // nothing and finishing unattended is the whole point.
  const TRANSIENT = /ENETUNREACH|EADDRNOTAVAIL|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EPIPE|Connection terminated|socket hang up|Query read timeout|ETIMEDOUT/i;
  async function batchWithRetry(sql) {
    let wait = 5000;
    for (let attempt = 1; ; attempt++) {
      try { return await pool.query(sql); }
      catch (e) {
        if (!TRANSIENT.test(e.message || '') || attempt > 20) throw e;
        process.stdout.write(`\n  ${e.message} — retry ${attempt} in ${wait / 1000}s\n`);
        await sleep(wait);
        wait = Math.min(wait * 2, 120000);
      }
    }
  }

  let done = 0;
  const t0 = Date.now();
  for (;;) {
    const { rowCount } = await batchWithRetry(`
      UPDATE jobs SET description = NULL
       WHERE id IN (
         SELECT id FROM jobs
          WHERE removed_at < now() - interval '${MIN_AGE_DAYS} days' AND description IS NOT NULL
          LIMIT ${BATCH})`);
    if (!rowCount) break;
    done += rowCount;
    const mins = (Date.now() - t0) / 60000;
    process.stdout.write(`\r  stripped ${n(done)} rows | ${Math.round(done / Math.max(mins, 0.01))}/min   `);
    if (PAUSE_MS) await sleep(PAUSE_MS);
  }
  console.log(`\r  stripped ${n(done)} rows                       `);

  const { rows: [after] } = await pool.query(
    'SELECT pg_size_pretty(pg_total_relation_size($1)) AS size', ['jobs']);
  console.log(`  jobs table now: ${after.size}`);
  console.log('  (space is freed for REUSE after autovacuum; the file shrinks only under pg_repack)');
  await pool.end();
})().catch((e) => { console.error('\nFATAL', e.message); process.exit(1); });
