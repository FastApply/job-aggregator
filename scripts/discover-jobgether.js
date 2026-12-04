#!/usr/bin/env node
/**
 * Find employers' own ATS boards through Jobgether, and add the ones we lack to LOCAL staging.
 *
 * WHY JOBGETHER. It re-lists remote jobs from employers' own boards, and each job page carries the
 * employer's real posting link (job-boards.greenhouse.io/iovancebiotherapeutics/jobs/...,
 * epiqsystems.wd503.myworkdayjobs.com/...). Checked 2026-10-07: 7 of 8 sampled jobs had one; the
 * rest are Jobgether "Easy apply" jobs with no outside board. So every board found here is one that
 * provably has a live posting, on a platform we already crawl and apply through.
 *
 * HOW, within their rules (robots.txt, 2026-10-07: Crawl-delay 2, /astroapi/ai/jobs.json allowed,
 * query-string URLs and /_server-islands/ disallowed):
 *   1. List jobs through the JSON API. It stops at page 10 (250 jobs) per query, so the catalogue is
 *      walked one role at a time (scripts/job-roles.js), the same sharding the other pulls use.
 *   2. For each company not seen before, fetch ONE of its job pages and read the posting link off
 *      it. The board then gives us all of that employer's jobs directly, so one page per employer
 *      is enough. Up to 3 jobs are tried before a company is recorded as having no outside board.
 *   3. Map the link to (ats, slug) with demand-crawl's deriveCompany, and insert the board unless
 *      staging already holds it under that (ats, slug). A held board that was retired as failed is
 *      reactivated, since a live posting is proof it answers again.
 * Every request is at least DELAY_MS (default 2000) after the previous one; there is no concurrency.
 *
 * Resumable: progress lives in jobgether_roles and jobgether_companies in the same database.
 * Every board it adds or reactivates is recorded in jobgether_companies.company_id; crawl just those with
 *   CLAIM_IDS_FROM=jobgether_companies node scripts/crawl-companies-local.js
 * and promote-cycle.sh carries them to production once they hold jobs.
 *
 *   node scripts/discover-jobgether.js                  # shadow: discover and report, write no boards
 *   APPLY=1 node scripts/discover-jobgether.js          # also insert/reactivate boards
 *   ROLES=50 node scripts/discover-jobgether.js         # first N roles only (smoke test)
 *
 * Env: APPLY, ROLES, DELAY_MS, DATABASE_URL (local staging only).
 */
const { Pool } = require('pg');
const { ALL_ROLES } = require('./job-roles');
const { deriveCompany } = require('../src/tasks/demand-crawl');
const { oracleBoard, personioBoard, pathOrSubBoard } = require('./lib/board-from-url');
const { isSupportedAts } = require('../src/utils/supported-ats');

const DB = process.env.DATABASE_URL || 'postgres://codev@localhost:5432/jobs_local';
{
  const h = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
  if (!['localhost', '127.0.0.1', '::1'].includes(h)) { console.error('Refusing: local staging only.'); process.exit(1); }
}
const APPLY = process.env.APPLY === '1';
const ROLES = ALL_ROLES.slice(0, parseInt(process.env.ROLES || '0', 10) || ALL_ROLES.length);
const DELAY_MS = Math.max(2000, parseInt(process.env.DELAY_MS || '2000', 10));
const API = 'https://jobgether.com/astroapi/ai/jobs.json';
const UA = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
  accept: 'text/html,application/json' };
const pool = new Pool({ connectionString: DB, max: 2 });
const q = (sql, p) => pool.query(sql, p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let last = 0;
async function politeGet(url) {
  const wait = last + DELAY_MS - Date.now();
  if (wait > 0) await sleep(wait);
  last = Date.now();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) { await sleep(15000 * (attempt + 1)); last = Date.now(); continue; }
      return { status: res.status, text: res.ok ? await res.text() : '' };
    } catch { await sleep(5000); last = Date.now(); }
  }
  return { status: 0, text: '' };
}

// The employer's posting link is in the page's embedded data, HTML-escaped ("&#38;" for "&").
const ATS_LINK = /https?:\/\/[a-z0-9.-]*(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkdayjobs\.com|icims\.com|bamboohr\.com|breezy\.hr|jobvite\.com|taleo\.net|oraclecloud\.com|paylocity\.com|rippling\.com|teamtailor\.com|recruitee\.com|personio\.(?:de|com)|pinpointhq\.com|applytojob\.com|zohorecruit\.[a-z.]+|successfactors\.(?:com|eu)|comeet\.co)\/[^"'<>\\\s]*/gi;
const unescape = (s) => s.replace(/&#38;|&amp;/g, '&').replace(/&#34;.*$/, '').replace(/[)&,]+$/, '');
function postingLinks(html) {
  return [...new Set((html.match(ATS_LINK) || []).map(unescape))]
    .filter((u) => !/\/(embed\/job_board|static|assets)\b/.test(u))
    .filter((u) => !/\.(webp|png|jpe?g|gif|svg|ico|css|js)(\?|$)/i.test(u));   // logos and assets, not postings
}




async function ensureTables() {
  await q(`CREATE TABLE IF NOT EXISTS jobgether_roles (role text PRIMARY KEY, pages int, jobs int, done_at timestamptz)`);
  await q(`CREATE TABLE IF NOT EXISTS jobgether_companies (
             company_key text PRIMARY KEY, company_name text, job_urls text[], tried int DEFAULT 0,
             posting_url text, ats text, slug text, outcome text, checked_at timestamptz, company_id int)`);
  await q(`ALTER TABLE jobgether_companies ADD COLUMN IF NOT EXISTS company_id int`);
}

async function listRole(role) {
  let pages = 0; let jobs = 0;
  for (let page = 1; page <= 10; page++) {
    const r = await politeGet(`${API}?keyword=${encodeURIComponent(role)}&limit=25&page=${page}`);
    if (r.status !== 200) break;
    let d; try { d = JSON.parse(r.text); } catch { break; }
    const list = d.jobs || [];
    pages++; jobs += list.length;
    for (const j of list) {
      if (!j.company || !j.url) continue;
      const key = j.company.trim().toLowerCase();
      // keep up to 3 job pages per company to try; new companies queue for a page check
      await q(`INSERT INTO jobgether_companies (company_key, company_name, job_urls) VALUES ($1, $2, ARRAY[$3])
               ON CONFLICT (company_key) DO UPDATE SET job_urls = CASE
                 WHEN jobgether_companies.outcome IS NULL AND cardinality(jobgether_companies.job_urls) < 3
                  AND NOT ($3 = ANY(jobgether_companies.job_urls))
                 THEN jobgether_companies.job_urls || $3 ELSE jobgether_companies.job_urls END`,
        [key, j.company.trim(), j.url]);
    }
    if (!(d.pagination && d.pagination.hasMore) || list.length < 25) break;
  }
  await q(`INSERT INTO jobgether_roles (role, pages, jobs, done_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (role) DO UPDATE SET pages = $2, jobs = $3, done_at = now()`, [role, pages, jobs]);
  return jobs;
}

const stats = { boardsNew: 0, boardsReactivated: 0, boardsHeld: 0, noBoard: 0, unsupported: 0 };
async function resolveCompanies() {
  const { rows } = await q(`SELECT company_key, company_name, job_urls, tried FROM jobgether_companies
                             WHERE outcome IS NULL AND tried < cardinality(job_urls) ORDER BY company_key`);
  for (const c of rows) {
    let found = null; let tried = c.tried;
    for (const url of c.job_urls.slice(c.tried)) {
      tried++;
      const r = await politeGet(url);
      for (const link of postingLinks(r.text)) {
        const d = oracleBoard(link) || personioBoard(link) || pathOrSubBoard(link) || deriveCompany(link, null, c.company_name, 'jobgether');
        if (d.slug && d.careerUrl && d.ats) { found = { link, ...d }; break; }
      }
      if (found) break;
    }
    if (!found) {
      await q(`UPDATE jobgether_companies SET tried = $2, outcome = CASE WHEN $2 >= 3 THEN 'no_board' END, checked_at = now()
                WHERE company_key = $1`, [c.company_key, tried]);
      if (tried >= 3) stats.noBoard++;
      continue;
    }
    let outcome; let companyId = null;
    if (!isSupportedAts(found.ats)) { outcome = `unsupported:${found.ats}`; stats.unsupported++; }
    else {
      // Oracle rows are stored with and without the site part (efds.em5 / efds.em5.CX_1), and some
      // under the old 'oraclecloud' label, so an Oracle board is matched on tenant.region alone.
      const { rows: held } = found.ats === 'oracle'
        ? await q(`SELECT id, status, error_message FROM companies
                    WHERE ats IN ('oracle', 'oraclecloud')
                      AND split_part(lower(ats_slug), '.', 1) || '.' || split_part(lower(ats_slug), '.', 2) = lower($1)
                    ORDER BY (status = 'active') DESC, id`, [found.slug.split('.').slice(0, 2).join('.')])
        : await q(`SELECT id, status, error_message FROM companies
                    WHERE ats = $1 AND lower(ats_slug) = lower($2) ORDER BY (status = 'active') DESC, id`, [found.ats, found.slug]);
      if (held.some((h) => h.status === 'active')) { outcome = 'held'; stats.boardsHeld++; }
      else if (held.length) {
        const f = held.find((h) => h.status === 'failed');
        if (f && APPLY) await q(`UPDATE companies SET status = 'active', last_synced_at = NULL, error_message = NULL, updated_at = now() WHERE id = $1`, [f.id]);
        if (f) companyId = f.id;
        outcome = f ? 'reactivated' : 'held_inactive'; if (f) stats.boardsReactivated++; else stats.boardsHeld++;
      } else {
        if (APPLY) {
          const ins = await q(`INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
                               VALUES ($1, $2, $3, $4, $5, 'active', 'jobgether', NULL, now(), now()) ON CONFLICT (career_url) DO NOTHING RETURNING id`,
            [c.company_name, found.domain, found.ats, found.slug, found.careerUrl]);
          companyId = ins.rows[0]?.id || null;
        }
        outcome = 'new'; stats.boardsNew++;
      }
    }
    await q(`UPDATE jobgether_companies SET tried = $2, posting_url = $3, ats = $4, slug = $5, outcome = $6, checked_at = now(), company_id = $7
              WHERE company_key = $1`, [c.company_key, tried, found.link, found.ats, found.slug, outcome, companyId]);
  }
}

(async () => {
  await ensureTables();
  const { rows: done } = await q(`SELECT role FROM jobgether_roles`);
  const doneSet = new Set(done.map((r) => r.role));
  const todo = ROLES.filter((r) => !doneSet.has(r));
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | ${todo.length} roles to list (${doneSet.size} done) | ${DELAY_MS}ms between requests`);
  const t0 = Date.now(); let i = 0;
  for (const role of todo) {
    const jobs = await listRole(role);
    i++;
    // resolve as we go, so boards start landing (and crawling) long before the listing finishes
    if (i % 10 === 0 || i === todo.length) {
      await resolveCompanies();
      const { rows: [s] } = await q(`SELECT count(*) companies, count(*) FILTER (WHERE outcome IS NOT NULL) resolved FROM jobgether_companies`);
      console.log(`[${((Date.now() - t0) / 60000).toFixed(0)}m] roles ${i}/${todo.length} (last: ${role}, ${jobs} jobs) | companies ${s.companies}, resolved ${s.resolved} | ${JSON.stringify(stats)}`);
    }
  }
  await resolveCompanies();
  const { rows: o } = await q(`SELECT coalesce(outcome, 'pending') outcome, count(*) FROM jobgether_companies GROUP BY 1 ORDER BY 2 DESC`);
  console.log('\noutcomes:'); for (const r of o) console.log(`  ${r.outcome.padEnd(28)} ${r.count}`);
  await pool.end();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
