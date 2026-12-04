#!/usr/bin/env node
/**
 * Repair LOCAL employer rows stored under an alias label with a broken board id.
 *
 * SHADOW BY DEFAULT. Nothing is written unless APPLY=1. Local database only.
 *
 *   node scripts/repair-misnamed-boards.js           # resolve + verify, print the plan
 *   APPLY=1 node scripts/repair-misnamed-boards.js   # write
 *
 * demand-crawl.js stored these in July-August 2026, before it folded alias labels and refused
 * generic path words: ats = oraclecloud / grnhse / icims2 / ..., ats_slug = "hcmUI", "careers",
 * "jobs". getAdapter() has no such label and the slug names no board, so they never synced (0 jobs).
 * An earlier pass deactivated most of them as duplicates of tracked boards; this handles the rest:
 *
 *   oraclecloud (status active)  host is {tenant}.fa.{region}.oraclecloud.com; the site number was
 *                                lost, so probe the adapter's usual ones (CX_1 first) on the public
 *                                requisitions API -> ats oracle, slug tenant.region.SITE
 *   grnhse (unsupported)         career_url is the employer's own site: the board token from the
 *                                page's Greenhouse links, else name guesses accepted only when the
 *                                board's own name matches the employer
 *   icims2 (unsupported)         custom career domain: the {x}.icims.com host the page links to
 *   myworkdayjobs / zohorecruit / taleo_careersection (unsupported)  boardFromUrl(career_url)
 *
 * Every candidate is checked live (oracle/greenhouse by their APIs, the rest by the adapter's own
 * fetchJobs). A board already tracked under the target (ats, slug) - or, for Oracle, the same
 * tenant host - marks the alias row inactive instead of creating a twin. Repaired rows get
 * status active, last_synced_at NULL, and their ids go to REPAIR_TABLE for CLAIM_IDS_FROM.
 *
 * Env: DATABASE_URL (default local jobs_local), APPLY=1, CONC (default 6),
 *      REPAIR_TABLE (default repair_misnamed_boards).
 */
const path = require('path');
const { Pool } = require('pg');
const { boardFromUrl } = require('./lib/board-from-url');
const { getAdapter } = require('../src/adapters');

const DB = process.env.DATABASE_URL || 'postgres://codev@localhost:5432/jobs_local';
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(DB)) { console.error('Refusing: local database only.'); process.exit(1); }
const APPLY = process.env.APPLY === '1';
const CONC = parseInt(process.env.CONC || '6', 10);
const TABLE = (process.env.REPAIR_TABLE || 'repair_misnamed_boards').replace(/[^a-z0-9_]/gi, '');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const ORACLE_SITES = ['CX_1', 'CX', 'CX_1001', 'CX_45001', 'CX_1003'];
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function get(url, json) {
  const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!res.ok) return null;
  return json ? res.json().catch(() => null) : res.text();
}

async function oracle(row) {
  const m = /^https?:\/\/([a-z0-9-]+)\.fa\.([a-z0-9]+)\.oraclecloud\.com/i.exec(row.career_url);
  if (!m) return { why: 'not an Oracle HCM host' };
  const [tenant, region] = [m[1].toLowerCase(), m[2].toLowerCase()];
  const host = `${tenant}.fa.${region}.oraclecloud.com`;
  for (const site of ORACLE_SITES) {
    const d = await get(`https://${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList&finder=findReqs;siteNumber=${site},limit=1`, true).catch(() => null);
    const total = d && d.items && d.items[0] && d.items[0].TotalJobsCount;
    if (total != null) {
      return { ats: 'oracle', slug: `${tenant}.${region}.${site}`, hostKey: `${tenant}.${region}.`,
        careerUrl: `https://${host}/hcmUI/CandidateExperience/en/sites/${site}`, domain: host, jobs: total };
    }
  }
  return { why: 'no candidate site answered' };
}

async function greenhouse(row) {
  const html = await get(row.career_url).catch(() => null) || '';
  const fromPage = [...html.matchAll(/(?:job-)?boards(?:-api)?\.greenhouse\.io\/(?:v1\/boards\/|embed\/job_board(?:\/js)?\?for=)?([A-Za-z0-9_-]+)/g)]
    .map((x) => x[1].toLowerCase()).filter((t) => !['embed', 'v1', 'js'].includes(t));
  let host = '';
  try { host = new URL(row.career_url).hostname.toLowerCase(); } catch { /* no host */ }
  const labels = host.split('.').filter((l) => !/^(www|careers?|jobs?|join|work|apply)$/.test(l));
  const sld = labels.length >= 2 ? labels[labels.length - 2] : labels[0] || '';
  const guesses = [sld, sld.replace(/-/g, ''), norm(row.company_name), norm(String(row.company_name || '').split(/\s+/)[0])];
  const tried = new Set();
  for (const [token, strong] of [...fromPage.map((t) => [t, true]), ...guesses.map((t) => [t, false])]) {
    if (!token || tried.has(token)) continue;
    tried.add(token);
    const b = await get(`https://boards-api.greenhouse.io/v1/boards/${token}`, true).catch(() => null);
    if (!b || !b.name) continue;
    // A guessed token is only this employer if the board calls itself by the employer's name.
    const a = norm(b.name), c = norm(row.company_name);
    if (!strong && !(a && c && (a.includes(c) || c.includes(a)))) continue;
    const j = await get(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs`, true).catch(() => null);
    return { ats: 'greenhouse', slug: token, careerUrl: `https://boards.greenhouse.io/${token}`,
      domain: 'boards.greenhouse.io', jobs: j && j.jobs ? j.jobs.length : null, note: strong ? 'page' : `name "${b.name}"` };
  }
  return { why: `no board (${fromPage.length} page links, guesses ${[...tried].join(',')})` };
}

async function viaAdapter(b) {
  try {
    const r = await getAdapter(b.ats).fetchJobs(b.slug);
    return { ...b, jobs: r.jobs.length };
  } catch (e) { return { why: `${b.ats}/${b.slug}: ${String(e.message).slice(0, 80)}` }; }
}

async function icims(row) {
  const html = await get(row.career_url).catch(() => null) || '';
  const subs = [...new Set([...html.matchAll(/https?:\/\/([a-z0-9-]+)\.icims\.com/gi)].map((x) => x[1].toLowerCase()))]
    .filter((s) => !/^(www|cdn|static|assets|careers-assets|login)$/.test(s));
  for (const s of subs) {
    const r = await viaAdapter({ ats: 'icims', slug: s, careerUrl: `https://${s}.icims.com`, domain: `${s}.icims.com` });
    if (!r.why) return r;
  }
  return { why: `no live iCIMS host (${subs.join(',') || 'none linked'})` };
}

async function fromUrl(row) {
  const b = boardFromUrl(row.career_url);
  if (!b || !b.ats || !b.slug) return { why: 'URL names no board' };
  return viaAdapter({ ats: b.ats, slug: b.slug, careerUrl: b.careerUrl, domain: b.domain });
}

const RESOLVE = { oraclecloud: oracle, grnhse: greenhouse, icims2: icims,
  myworkdayjobs: fromUrl, zohorecruit: fromUrl, taleo_careersection: fromUrl };

(async () => {
  const db = new Pool({ connectionString: DB, max: 3 });
  console.log(`mode: ${APPLY ? 'APPLY (writing local)' : 'SHADOW (no writes)'}\n`);
  const { rows } = await db.query(`
    SELECT id, ats, ats_slug, career_url, company_name, status FROM companies
     WHERE (ats = 'oraclecloud' AND status = 'active')
        OR (ats IN ('grnhse','icims2','myworkdayjobs','zohorecruit','taleo_careersection') AND status = 'unsupported')
     ORDER BY ats, id`);
  console.log(`rows to resolve: ${rows.length}`);

  const out = new Array(rows.length);
  let next = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    for (let i; (i = next++) < rows.length;) {
      const r = rows[i];
      out[i] = await RESOLVE[r.ats](r).catch((e) => ({ why: `error ${e.message}` }));
    }
  }));

  if (APPLY) await db.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (company_id int PRIMARY KEY, old_ats text, new_ats text, new_slug text, repaired_at timestamptz DEFAULT now())`);
  const tally = {};
  const seenTarget = new Map(); // two alias rows resolving to the same board: the first wins
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], b = out[i];
    const t = (tally[r.ats] = tally[r.ats] || { repaired: 0, duplicate: 0, unresolved: 0, jobs: 0 });
    if (b.why) {
      t.unresolved++;
      console.log(`  -  ${r.ats.padEnd(19)} #${r.id} ${String(r.company_name).slice(0, 30).padEnd(30)} ${b.why}`);
      // Already-unsupported rows keep their status; an active one stops posing as a crawlable board.
      if (APPLY && r.status === 'active') {
        await db.query(`UPDATE companies SET status = 'unsupported', error_message = $2, updated_at = NOW() WHERE id = $1`,
          [r.id, `alias "${r.ats}": ${b.why}`]);
      }
      continue;
    }
    const key = `${b.ats}|${b.slug.toLowerCase()}`;
    const { rows: ex } = await db.query(
      `SELECT id FROM companies WHERE id <> $1 AND ((ats = $2 AND (lower(ats_slug) = lower($3) OR ($4::text IS NOT NULL AND lower(ats_slug) LIKE lower($4) || '%')))
          OR career_url = $5) ORDER BY (status = 'active') DESC, id LIMIT 1`,
      [r.id, b.ats, b.slug, b.hostKey || null, b.careerUrl]);
    const dupOf = ex[0] ? ex[0].id : seenTarget.get(key);
    if (dupOf) {
      t.duplicate++;
      console.log(`  =  ${r.ats.padEnd(19)} #${r.id} ${String(r.company_name).slice(0, 30).padEnd(30)} ${b.ats}/${b.slug} already tracked as #${dupOf}`);
      if (APPLY) await db.query(`UPDATE companies SET status = 'inactive', error_message = $2, updated_at = NOW() WHERE id = $1`,
        [r.id, `alias "${r.ats}" resolved to ${b.ats}/${b.slug}, already tracked as company #${dupOf}`]);
      continue;
    }
    seenTarget.set(key, r.id);
    t.repaired++; t.jobs += b.jobs || 0;
    console.log(`  +  ${r.ats.padEnd(19)} #${r.id} ${String(r.company_name).slice(0, 30).padEnd(30)} -> ${b.ats}/${b.slug}  (${b.jobs ?? '?'} jobs${b.note ? `, ${b.note}` : ''})`);
    if (APPLY) {
      await db.query(`UPDATE companies SET ats = $2, ats_slug = $3, career_url = $4, domain = $5, status = 'active',
                              error_message = NULL, last_synced_at = NULL, updated_at = NOW() WHERE id = $1`,
        [r.id, b.ats, b.slug, b.careerUrl, b.domain]);
      await db.query(`INSERT INTO ${TABLE} (company_id, old_ats, new_ats, new_slug) VALUES ($1,$2,$3,$4) ON CONFLICT (company_id) DO NOTHING`,
        [r.id, r.ats, b.ats, b.slug]);
    }
  }
  console.log('\nper label:');
  for (const [k, v] of Object.entries(tally)) {
    console.log(`  ${k.padEnd(19)} repaired ${String(v.repaired).padStart(4)} (${v.jobs} open jobs) | already tracked ${String(v.duplicate).padStart(4)} | unresolved ${String(v.unresolved).padStart(4)}`);
  }
  if (!APPLY) console.log('\nSHADOW: nothing written. Re-run with APPLY=1.');
  await db.end();
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
