#!/usr/bin/env node
/**
 * Copy job descriptions that local holds onto production rows that have none.
 *
 * SHADOW BY DEFAULT. Nothing is written unless APPLY=1.
 *
 *   node scripts/promote-descriptions-to-prod.js                      # counts per platform
 *   APPLY=1 node scripts/promote-descriptions-to-prod.js              # write
 *   PLATFORMS=eightfold,avature,paycom node scripts/promote-descriptions-to-prod.js
 *
 * promote-missing-to-prod.js only INSERTS: once a job is in prod it never touches it again. That is
 * right for everything except the description, because Eightfold and Avature crawls fetch the
 * detail page for only their first 150-250 postings per employer and promote the rest without
 * one. The local description pass fills those afterwards; this carries the fill across.
 *
 * Only ever fills a NULL: `WHERE description IS NULL` is on the UPDATE itself, so a description prod
 * already has (including one the worker's own backfill wrote a moment ago) is never replaced.
 * Matched on (prod company, external_id): the promoter copies external_id verbatim and prod's own
 * crawler builds the same id from the same adapter. Never copies 'N/A' (the backfill's "this
 * posting has no public description" marker) or anything shorter than MIN_LEN.
 *
 * description is not an indexed field (see jobs_mark_index_dirty), so these updates add nothing to
 * the search-index outbox.
 *
 * Env: LOCAL_URL, PROD_URL (default ~/.fastapply-database-url), APPLY=1,
 *      PLATFORMS (default eightfold,avature), CONCURRENCY (default 3), BATCH (default 200),
 *      MIN_LEN (default 50).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');
const { descriptionSha1 } = require('../src/enrich/description-hash');

const LOCAL_URL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
const PROD_URL = process.env.PROD_URL || fs.readFileSync(path.join(os.homedir(), '.fastapply-database-url'), 'utf8').trim();
const APPLY = process.env.APPLY === '1';
const PLATFORMS = (process.env.PLATFORMS || 'eightfold,avature').split(',').map((s) => s.trim()).filter(Boolean);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '3', 10);
const BATCH = parseInt(process.env.BATCH || '200', 10);
const MIN_LEN = parseInt(process.env.MIN_LEN || '50', 10);
// Same family as promote-missing-to-prod.js: the query never reached Postgres, so retry it.
const TRANSIENT_NET = /ENETUNREACH|EADDRNOTAVAIL|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EPIPE|Connection terminated|socket hang up|Query read timeout|ETIMEDOUT/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => Number(v).toLocaleString();

(async () => {
  const POOL = { keepAlive: true, keepAliveInitialDelayMillis: 10000, max: CONCURRENCY + 2 };
  const local = new Pool({ connectionString: LOCAL_URL, ...POOL, statement_timeout: 300000, query_timeout: 360000 });
  const prod = new Pool({ connectionString: PROD_URL, ssl: { rejectUnauthorized: false }, ...POOL,
    statement_timeout: 180000, query_timeout: 240000, connectionTimeoutMillis: 20000 });
  local.on('error', (e) => console.log(`\n  [local pool] ${e.message} (recovering)`));
  prod.on('error', (e) => console.log(`\n  [prod pool] ${e.message} (recovering)`));
  console.log(`mode: ${APPLY ? 'APPLY (writing to prod)' : 'SHADOW (no writes)'} | platforms: ${PLATFORMS.join(',')}\n`);

  // Prod's (ats, lower(slug)) -> id, loaded once; lowest id wins, as in the promoter.
  const prodCo = new Map();
  for (const r of (await prod.query(
    'SELECT id, ats, lower(ats_slug) AS s FROM companies WHERE ats = ANY($1) AND ats_slug IS NOT NULL ORDER BY id', [PLATFORMS])).rows) {
    const k = `${r.ats}|${r.s}`;
    if (!prodCo.has(k)) prodCo.set(k, r.id);
  }

  // Local employers that hold at least one usable description, grouped like the promoter.
  const { rows: work } = await local.query(`
    SELECT c.ats, min(c.ats_slug) AS ats_slug, array_agg(DISTINCT c.id) AS local_ids
      FROM companies c JOIN jobs j ON j.company_id = c.id
     WHERE c.ats = ANY($1) AND c.ats_slug IS NOT NULL AND j.ats = c.ats
       AND j.description IS NOT NULL AND j.description <> 'N/A' AND length(j.description) >= $2
     GROUP BY c.ats, lower(c.ats_slug)`, [PLATFORMS, MIN_LEN]);
  console.log(`local employers with descriptions: ${n(work.length)}`);

  const per = Object.fromEntries(PLATFORMS.map((p) => [p, { employers: 0, prodMissing: 0, fillable: 0, filled: 0 }]));
  let errors = 0, cursor = 0, doneCount = 0;

  async function one(c) {
    const prodId = prodCo.get(`${c.ats}|${String(c.ats_slug).toLowerCase()}`);
    if (!prodId) return;
    const s = per[c.ats];
    // Indexed on company_id: one employer's description-less rows.
    const { rows: holes } = await prod.query(
      'SELECT id, external_id FROM jobs WHERE company_id = $1 AND description IS NULL AND removed_at IS NULL', [prodId]);
    if (!holes.length) return;
    s.employers++;
    s.prodMissing += holes.length;
    const idOf = new Map(holes.map((h) => [h.external_id, h.id]));
    const { rows: have } = await local.query(`
      SELECT DISTINCT ON (external_id) external_id, description FROM jobs
       WHERE company_id = ANY($1::bigint[]) AND external_id = ANY($2::text[])
         AND description IS NOT NULL AND description <> 'N/A' AND length(description) >= $3
       ORDER BY external_id, last_seen_at DESC NULLS LAST`, [c.local_ids, [...idOf.keys()], MIN_LEN]);
    s.fillable += have.length;
    if (!APPLY) return;
    for (let i = 0; i < have.length; i += BATCH) {
      const chunk = have.slice(i, i + BATCH);
      const res = await prod.query(
        `UPDATE jobs j SET description = v.d, description_sha1 = v.sha
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS v(id, d, sha)
          WHERE j.id = v.id AND j.description IS NULL`,
        [chunk.map((r) => idOf.get(r.external_id)), chunk.map((r) => r.description), chunk.map((r) => descriptionSha1(r.description))]);
      s.filled += res.rowCount;
    }
  }

  async function worker() {
    for (;;) {
      const c = work[cursor++];
      if (!c) return;
      for (let attempt = 0; ; attempt++) {
        try { await one(c); break; } catch (e) {
          if (TRANSIENT_NET.test(e.message || '') && attempt < 6) { await sleep(Math.min(5000 * 2 ** attempt, 120000)); continue; }
          errors++;
          if (errors <= 5) console.log(`\n  error on ${c.ats}/${c.ats_slug}: ${e.message}`);
          break;
        }
      }
      if (++doneCount % 10 === 0) process.stdout.write(`\r  employers ${n(doneCount)}/${n(work.length)} | errors ${errors}   `);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log('\n\nper platform:');
  for (const [p, s] of Object.entries(per)) {
    console.log(`  ${p.padEnd(12)} employers ${n(s.employers).padStart(6)} | prod rows without description ${n(s.prodMissing).padStart(8)}`
      + ` | local can fill ${n(s.fillable).padStart(8)}${APPLY ? ` | FILLED ${n(s.filled)}` : ''}`);
  }
  console.log(`  errors: ${errors}`);
  if (!APPLY) console.log('\nSHADOW — nothing written. Re-run with APPLY=1.');
  await local.end(); await prod.end();
  if (errors && errors >= work.length / 2) process.exit(2);
})().catch((e) => { console.error('\nFATAL', e.message); process.exit(1); });
