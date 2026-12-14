#!/usr/bin/env node
'use strict';
/**
 * Delete the companies we do not crawl, and their jobs (product decision, 2026-12-14).
 *
 * Product rule: boards are a source of employers, and no company we do not automate is kept. These
 * are the rows older imports left behind: 'direct' (an employer's own site, copied from an
 * aggregator), 'simplify' (Simplify's own pages) and any other platform with no adapter in
 * src/utils/supported-ats.js. The ingest paths no longer create them (map-aggregators-local.js,
 * promote-missing-to-prod.js, demand-crawl.js).
 *
 * TWO PHASES, because a DELETE never reaches search. Meilisearch drops a job when meili-sync reads a
 * removed row out of the index_dirty_at outbox, and only an UPDATE sets that flag (no trigger fires on
 * DELETE). Deleting a live job straight away would leave it searchable, and applyable, for good.
 *
 *   node scripts/delete-unsupported-companies.js                              # dry run: counts only
 *   node scripts/delete-unsupported-companies.js --retire --confirm=<db-host>  # 1. mark live jobs removed
 *   node scripts/delete-unsupported-companies.js --delete --confirm=<db-host>  # 2. hard delete, once 1 reached search
 *
 * --retire sets removed_at and removed_reason on the live jobs (reversible: clear both where
 * removed_reason = REASON), paced on the search outbox like every bulk write here.
 * --delete refuses a company that still has a live job or a job search has not caught up with, then
 * deletes its jobs and the company. That cannot be undone.
 *
 * Alias labels (grnhse, ultipro, myworkdayjobs, ...) are NOT deleted: their platform IS crawled, the
 * row only carries the wrong label. They are listed so they can be relabelled.
 *
 * Env: DATABASE_URL (no .env is loaded). BATCH (500 companies), MAX_OUTBOX (20000), POLL_MS (20000).
 */
const { Pool } = require('pg');
const { SUPPORTED_ATS, ATS_ALIAS } = require('../src/utils/supported-ats');

const REASON = 'unsupported platform (2026-12-14)';
const USAGE = 'usage: delete-unsupported-companies.js [--retire | --delete] [--confirm=<db-host>]';
const BATCH = parseInt(process.env.BATCH || '500', 10);
const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '20000', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
const n = (v) => Number(v).toLocaleString();

function parseArgs(argv) {
  const o = { retire: false, delete: false, confirm: null };
  for (const a of argv) {
    if (a === '--retire') o.retire = true;
    else if (a === '--delete') o.delete = true;
    else if (a.startsWith('--confirm=')) o.confirm = a.slice('--confirm='.length).trim().toLowerCase();
    else throw new Error(`unknown argument "${a}"\n${USAGE}`);
  }
  if (o.retire && o.delete) throw new Error(`--retire and --delete are separate runs\n${USAGE}`);
  if (o.confirm && !o.retire && !o.delete) throw new Error(`--confirm only goes with --retire or --delete\n${USAGE}`);
  return o;
}

/** The labels kept: every platform we crawl, and the aliases of one (relabelled, not deleted). */
function keptLabels() {
  return [...new Set([...SUPPORTED_ATS, ...Object.keys(ATS_ALIAS)])];
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const isLocalUrl = (url) => /@(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForOutbox(q) {
  for (;;) {
    const { rows: [o] } = await q('SELECT count(*) AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
    if (Number(o.n) <= MAX_OUTBOX) return;
    process.stdout.write(`\r  search outbox ${n(o.n)} > ${n(MAX_OUTBOX)}, waiting...   `);
    await sleep(POLL_MS);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error(`DATABASE_URL is not set.\n${USAGE}`);
  const host = hostOf(url);
  if ((opts.retire || opts.delete) && opts.confirm !== host) {
    throw new Error(`${opts.retire ? '--retire' : '--delete'} needs --confirm=${host}   (this run would write to ${host})`);
  }
  const pool = new Pool({ connectionString: url, max: 1, ssl: isLocalUrl(url) || !/sslmode=require/.test(url) ? false : { rejectUnauthorized: false } });
  const q = (sql, p) => pool.query(sql, p);
  const kept = keptLabels();
  console.log(`database host: ${host}   mode: ${opts.retire ? 'RETIRE (writing)' : opts.delete ? 'DELETE (writing, cannot be undone)' : 'dry run (read only)'}\n`);

  // Counted in one read-only transaction.
  await q('BEGIN READ ONLY');
  await q("SET LOCAL statement_timeout = '1500s'");
  const { rows: byAts } = await q(`
    SELECT coalesce(c.ats, '(none)') AS ats, count(*) AS companies,
           coalesce(sum(j.total), 0) AS jobs, coalesce(sum(j.live), 0) AS live, coalesce(sum(j.dirty), 0) AS dirty
      FROM companies c
      LEFT JOIN LATERAL (SELECT count(*) AS total, count(*) FILTER (WHERE removed_at IS NULL) AS live,
                                count(*) FILTER (WHERE index_dirty_at IS NOT NULL) AS dirty
                           FROM jobs WHERE company_id = c.id) j ON true
     WHERE c.ats IS NULL OR NOT (c.ats = ANY($1::text[]))
     GROUP BY 1 ORDER BY 2 DESC`, [kept]);
  const { rows: aliases } = await q(`SELECT ats, count(*) AS n FROM companies WHERE ats = ANY($1::text[]) GROUP BY 1 ORDER BY 2 DESC`, [Object.keys(ATS_ALIAS)]);
  const { rows: [dangling] } = await q(`SELECT count(*) AS n FROM companies k JOIN companies c ON c.id = k.canonical_id
     WHERE (k.ats = ANY($1::text[])) AND (c.ats IS NULL OR NOT (c.ats = ANY($1::text[])))`, [kept]);
  await q('ROLLBACK');

  const tot = byAts.reduce((t, r) => ({ c: t.c + Number(r.companies), j: t.j + Number(r.jobs), l: t.l + Number(r.live), d: t.d + Number(r.dirty) }), { c: 0, j: 0, l: 0, d: 0 });
  console.log('companies on a platform we do not crawl:');
  console.log(`  ${'platform'.padEnd(24)} ${'companies'.padStart(10)} ${'jobs'.padStart(11)} ${'live'.padStart(11)} ${'search lag'.padStart(10)}`);
  for (const r of byAts) console.log(`  ${String(r.ats).padEnd(24)} ${n(r.companies).padStart(10)} ${n(r.jobs).padStart(11)} ${n(r.live).padStart(11)} ${n(r.dirty).padStart(10)}`);
  console.log(`  ${'TOTAL'.padEnd(24)} ${n(tot.c).padStart(10)} ${n(tot.j).padStart(11)} ${n(tot.l).padStart(11)} ${n(tot.d).padStart(10)}`);
  console.log(`\nalias labels, kept (relabel instead): ${aliases.map((a) => `${a.ats} ${n(a.n)}`).join(', ') || 'none'}`);
  console.log(`kept companies pointing (canonical_id) at one of these: ${n(dangling.n)}`);

  if (!opts.retire && !opts.delete) {
    console.log(`\nDRY RUN: nothing changed. Next: --retire --confirm=${host}, then once search has caught up, --delete --confirm=${host}`);
    await pool.end();
    return;
  }

  // Walk the target companies by id, BATCH at a time.
  let last = 0, companiesDone = 0, jobsChanged = 0, companiesDeleted = 0, held = 0;
  for (;;) {
    const { rows } = await q(`SELECT id FROM companies WHERE id > $1 AND (ats IS NULL OR NOT (ats = ANY($2::text[]))) ORDER BY id LIMIT $3`, [last, kept, BATCH]);
    if (!rows.length) break;
    const ids = rows.map((r) => r.id);
    last = ids[ids.length - 1];
    if (opts.retire) {
      await waitForOutbox(q);
      const r = await q(`UPDATE jobs SET removed_at = NOW(), removed_reason = $2
                          WHERE company_id = ANY($1::int[]) AND removed_at IS NULL`, [ids, REASON]);
      jobsChanged += r.rowCount;
    } else {
      // Only companies whose jobs are all removed AND already read by meili-sync.
      const { rows: ready } = await q(`SELECT c.id FROM companies c WHERE c.id = ANY($1::int[])
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.company_id = c.id AND (j.removed_at IS NULL OR j.index_dirty_at IS NOT NULL))`, [ids]);
      const ok = ready.map((r) => r.id);
      held += ids.length - ok.length;
      if (ok.length) {
        await q('BEGIN');
        const dj = await q('DELETE FROM jobs WHERE company_id = ANY($1::int[])', [ok]);
        await q('UPDATE companies SET canonical_id = NULL WHERE canonical_id = ANY($1::int[])', [ok]);
        const dc = await q('DELETE FROM companies WHERE id = ANY($1::int[])', [ok]);
        await q('COMMIT');
        jobsChanged += dj.rowCount; companiesDeleted += dc.rowCount;
      }
    }
    companiesDone += ids.length;
    process.stdout.write(`\r  companies ${n(companiesDone)} / ${n(tot.c)}   jobs ${opts.retire ? 'retired' : 'deleted'} ${n(jobsChanged)}${opts.delete ? `   companies deleted ${n(companiesDeleted)}   held ${n(held)}` : ''}      `);
  }
  console.log('');
  if (opts.retire) {
    console.log(`\nRetired ${n(jobsChanged)} live jobs (removed_reason "${REASON}"). Search drops them as meili-sync reads the outbox.`);
    console.log(`Undo: UPDATE jobs SET removed_at = NULL, removed_reason = NULL WHERE removed_reason = '${REASON}';`);
  } else {
    console.log(`\nDeleted ${n(companiesDeleted)} companies and ${n(jobsChanged)} jobs.${held ? ` Held ${n(held)} companies whose jobs search had not caught up with: run --delete again later.` : ''}`);
  }
  await pool.end();
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { parseArgs, keptLabels, REASON };
