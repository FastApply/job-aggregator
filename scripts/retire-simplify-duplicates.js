#!/usr/bin/env node
/**
 * Retire production jobs imported from Simplify that a native crawl now holds under the same URL.
 *
 * SHADOW BY DEFAULT. Nothing is written unless APPLY=1.
 *
 *   node scripts/retire-simplify-duplicates.js            # counts per platform
 *   APPLY=1 node scripts/retire-simplify-duplicates.js    # retire
 *
 * The Simplify import stored postings under placeholder employers (companies.ats = 'simplify')
 * without descriptions. When a native crawl of the same employer is promoted, the promoter dedupes
 * on URL per company only, so the native copy (with its description) lands next to the Simplify one
 * and the board shows the posting twice. This retires the Simplify copy: removed_at + removed_reason,
 * never a delete, so it can be undone and the index trigger drops it from search.
 *
 * Match: the same URL, ignoring fragment, trailing slash, case and any query parameter except those
 * that name the posting (partnerid, jobid, domain), on a job whose own company carries the platform
 * as its ats. Checked 2026-10-24 on 1,179 Eightfold pairs: same posting id and place; Simplify only
 * appended " - {department}" to the title. Rows still pointing at simplify.jobs are NOT touched:
 * nothing proves which native posting they copy.
 *
 * Env: PROD_URL (default ~/.fastapply-database-url), APPLY=1, PLATFORMS (comma list),
 *      BATCH (default 1000), OUTBOX_MAX (default 40000: pause while the index backlog is deeper).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('pg');

const PROD_URL = process.env.PROD_URL || fs.readFileSync(path.join(os.homedir(), '.fastapply-database-url'), 'utf8').trim();
const APPLY = process.env.APPLY === '1';
const PLATFORMS = (process.env.PLATFORMS || 'eightfold,brassring,avature,paycom,dayforce,manatal,visma,recman,hrmanager,talentadore')
  .split(',').map((s) => s.trim()).filter(Boolean);
const BATCH = parseInt(process.env.BATCH || '1000', 10);
const OUTBOX_MAX = parseInt(process.env.OUTBOX_MAX || '40000', 10);
const REASON = 'duplicate of native crawl (simplify import)';
const HOSTS = '(\\.eightfold\\.ai/|sjobs\\.brassring\\.com|\\.avature\\.net/|paycomonline\\.|dayforcehcm\\.com|careers-page\\.com|recman|hr-manager|talentadore|visma)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// URL key: path without query/fragment/trailing slash, plus the query parameters that name the
// posting. BrassRing keeps the job in ?partnerid=&jobid= and Eightfold's shared host in ?domain=;
// stripping the whole query made one BrassRing link "match" all 43,000 BrassRing jobs.
const norm = `lower(regexp_replace(j.url, '[?#].*$|/$', ''))
  || coalesce('|p=' || substring(j.url from '(?i)[?&]partnerid=([0-9]+)'), '')
  || coalesce('|j=' || substring(j.url from '(?i)[?&]jobid=([0-9]+)'), '')
  || coalesce('|d=' || lower(substring(j.url from '(?i)[?&]domain=([a-z0-9.-]+)')), '')`;

(async () => {
  const db = new Client({ connectionString: PROD_URL, ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(PROD_URL) ? false : { rejectUnauthorized: false } });
  await db.connect();
  await db.query("SET statement_timeout = '600s'");
  console.log(`mode: ${APPLY ? 'APPLY (writing to prod)' : 'SHADOW (no writes)'} | platforms: ${PLATFORMS.join(',')}`);

  await db.query('CREATE TEMP TABLE plats(a text)');
  await db.query('INSERT INTO plats SELECT unnest($1::text[])', [PLATFORMS]);
  // Simplify copies: on a placeholder employer, tagged with the platform or pointing at its host.
  await db.query(`CREATE TEMP TABLE sim AS
    SELECT j.id, j.ats, ${norm} AS u FROM jobs j JOIN companies c ON c.id = j.company_id
     WHERE j.removed_at IS NULL AND c.ats = 'simplify'
       AND (j.ats IN (SELECT a FROM plats) OR (j.ats = 'simplify' AND j.url ~* '${HOSTS}'))`);
  await db.query(`CREATE TEMP TABLE native AS
    SELECT DISTINCT ${norm} AS u FROM jobs j JOIN companies c ON c.id = j.company_id
     WHERE j.removed_at IS NULL AND j.ats IN (SELECT a FROM plats) AND c.ats = j.ats`);
  const { rows: plan } = await db.query(`
    SELECT s.ats, count(*)::int AS simplify_jobs, count(n.u)::int AS duplicates
      FROM sim s LEFT JOIN native n ON n.u = s.u GROUP BY 1 ORDER BY 2 DESC`);
  for (const r of plan) console.log(`  ${r.ats.padEnd(12)} simplify copies ${String(r.simplify_jobs).padStart(7)} | duplicate a native job ${String(r.duplicates).padStart(7)}`);
  const { rows: idRows } = await db.query('SELECT s.id FROM sim s JOIN native n ON n.u = s.u ORDER BY s.id');
  const ids = idRows.map((r) => r.id);
  console.log(`  total to retire: ${ids.length}`);

  if (APPLY) {
    let done = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      for (;;) {
        const { rows } = await db.query('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
        if (rows[0].n <= OUTBOX_MAX) break;
        console.log(`  index backlog ${rows[0].n} > ${OUTBOX_MAX}, waiting`);
        await sleep(30000);
      }
      const { rowCount } = await db.query(
        'UPDATE jobs SET removed_at = NOW(), removed_reason = $2 WHERE id = ANY($1::bigint[]) AND removed_at IS NULL',
        [ids.slice(i, i + BATCH), REASON]);
      done += rowCount;
      process.stdout.write(`\r  retired ${done}/${ids.length}   `);
    }
    console.log(`\n  done: ${done} retired, reason "${REASON}"`);
  }
  await db.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
