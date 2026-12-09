#!/usr/bin/env node
/**
 * Add the employer ATS boards behind a source's apply links to LOCAL staging, for platforms we apply
 * through. Jobs are not copied from the source: each new board is crawled with its own adapter
 * (crawl-companies-local.js CLAIM_IDS_FROM=discovered_boards), so its jobs arrive in exactly the form
 * the production crawler makes and promote-missing-to-prod.js dedupes them by URL.
 *
 * Sources
 *   SOURCE=platsbanken        Swedish public employment service ads already pulled into agg_raw
 *                             (platsbanken, platsbanken_remote), application_details.url + teamtailorHost
 *   FILE=<x.jsonl>            any list of {url, company?, teamtailorHost?} lines (Finland, Norway, ...)
 *
 * Per board: new -> inserted (origin=TAG) | held active -> skipped | held but failed -> reactivated.
 * Every inserted/reactivated id goes into discovered_boards(company_id, tag, ...) for the crawler.
 *
 *   SOURCE=platsbanken node scripts/discover-boards-from-urls.js            # shadow
 *   SOURCE=platsbanken APPLY=1 node scripts/discover-boards-from-urls.js
 *   FILE=out/finland.jsonl TAG=tyomarkkinatori APPLY=1 node scripts/discover-boards-from-urls.js
 */
const fs = require('fs');
const { Pool } = require('pg');
const { boardFromUrl } = require('./lib/board-from-url');
const { resolveNordicBoards } = require('./lib/nordic-resolve');
const { isSupportedAts } = require('../src/utils/supported-ats');

const DB = process.env.DATABASE_URL || 'postgres://codev@localhost:5432/jobs_local';
{
  const h = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
  if (!['localhost', '127.0.0.1', '::1'].includes(h)) { console.error('Refusing: local staging only.'); process.exit(1); }
}
const APPLY = process.env.APPLY === '1';
const SOURCE = process.env.SOURCE || '';
const FILE = process.env.FILE || '';
const TAG = process.env.TAG || SOURCE || 'discovery';
// adapters exist on main for these even where this branch's supported-ats list predates them
const NORDIC = new Set(['varbi', 'reachmee', 'jobylon', 'visma', 'recman', 'hrmanager', 'talentadore', 'dayforce', 'manatal', 'paycom', 'eightfold', 'avature', 'brassring']);
const supported = (ats) => isSupportedAts(ats) || NORDIC.has(ats);
const pool = new Pool({ connectionString: DB, max: 2 });
const q = (s, p) => pool.query(s, p);

async function links() {
  if (SOURCE === 'platsbanken') {
    const { rows } = await q(`SELECT payload->'application_details'->>'url' AS url, payload->>'teamtailorHost' AS tt,
                                     payload->'employer'->>'name' AS company, payload->'employer'->>'organization_number' AS org
                                FROM agg_raw WHERE source IN ('platsbanken','platsbanken_remote')
                                 AND coalesce(payload->>'removed','false') = 'false'
                                 -- the pull never flags a closed ad, but each refresh restamps the live ones
                                 AND last_fetched_at > now() - interval '3 days'`);
    return rows.map((r) => ({ url: r.url, company: r.company, teamtailorHost: r.tt, org: r.org }));
  }
  if (FILE) return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  throw new Error('set SOURCE=platsbanken or FILE=<jsonl>');
}

(async () => {
  await q(`CREATE TABLE IF NOT EXISTS discovered_boards (company_id int PRIMARY KEY, tag text, ats text, slug text,
             ads int, outcome text, created_at timestamptz DEFAULT now())`);
  const ads = await links();
  // Jobylon apply links carry a JOB id; the adapter needs the employer's numeric COMPANY id, which
  // the job page shows (emp.jobylon.com/jobs/{id}/ -> ".../companies/{companyId}/..."). One fetch per
  // distinct job, a second apart; the result rewrites the ad's url to the company's board.
  const jobylonJobs = [...new Set(ads.map((a) => (/emp\.jobylon\.com\/(?:applications\/)?jobs\/(\d+)/.exec(a.url || '') || [])[1]).filter(Boolean))];
  const jobylonCompany = new Map();
  for (const id of jobylonJobs) {
    try {
      const r = await fetch(`https://emp.jobylon.com/jobs/${id}/`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
      const m = r.ok ? /companies\/(\d+)/.exec(await r.text()) : null;
      if (m) jobylonCompany.set(id, m[1]);
    } catch { /* leave unresolved */ }
    await new Promise((res) => setTimeout(res, 1000));
  }
  if (jobylonJobs.length) console.log(`jobylon: ${jobylonJobs.length} job links -> ${new Set(jobylonCompany.values()).size} employers`);
  // Visma, Recman, HR-Manager, Talentadore: Visma's board is the ad's org number, the others need one
  // fetch per new link (cached in board_link_cache).
  const nordic = await resolveNordicBoards(ads.filter((a) => a.url), q);
  const boards = new Map(); const skipped = { noLink: 0, unparsed: 0, unsupported: {} };
  for (const a of ads) {
    if (!a.url) { skipped.noLink++; continue; }
    const jy = /emp\.jobylon\.com\/(?:applications\/)?jobs\/(\d+)/.exec(a.url);
    const b = jy ? (jobylonCompany.has(jy[1]) ? { ats: 'jobylon', slug: jobylonCompany.get(jy[1]),
      careerUrl: `https://emp.jobylon.com/companies/${jobylonCompany.get(jy[1])}/`, domain: 'emp.jobylon.com' } : null)
      : nordic.has(a.url) ? nordic.get(a.url) : boardFromUrl(a.url, a);
    if (!b) { skipped.unparsed++; continue; }
    if (!supported(b.ats)) { skipped.unsupported[b.ats] = (skipped.unsupported[b.ats] || 0) + 1; continue; }
    const k = `${b.ats}|${b.slug.toLowerCase()}`;
    const e = boards.get(k) || { ...b, company: a.company, ads: 0 };
    e.ads++; boards.set(k, e);
  }
  const per = {}; const tally = (ats, what, n = 1) => { (per[ats] ||= { boards: 0, ads: 0, new: 0, held: 0, reactivated: 0 })[what] += n; };
  for (const b of boards.values()) {
    tally(b.ats, 'boards'); tally(b.ats, 'ads', b.ads);
    const { rows: held } = b.ats === 'oracle'
      ? await q(`SELECT id, status FROM companies WHERE ats IN ('oracle','oraclecloud')
                  AND split_part(lower(ats_slug),'.',1)||'.'||split_part(lower(ats_slug),'.',2) = lower($1)`, [b.slug.split('.').slice(0, 2).join('.')])
      : await q(`SELECT id, status FROM companies WHERE ats = $1 AND lower(ats_slug) = lower($2)`, [b.ats, b.slug]);
    let id = null; let outcome;
    if (held.some((h) => h.status === 'active')) { outcome = 'held'; tally(b.ats, 'held'); }
    else if (held.find((h) => h.status === 'failed')) {
      id = held.find((h) => h.status === 'failed').id; outcome = 'reactivated'; tally(b.ats, 'reactivated');
      if (APPLY) await q(`UPDATE companies SET status='active', last_synced_at=NULL, error_message=NULL, updated_at=now() WHERE id=$1`, [id]);
    } else if (held.length) { outcome = 'held'; tally(b.ats, 'held'); }
    else {
      outcome = 'new'; tally(b.ats, 'new');
      if (APPLY) {
        const r = await q(`INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
                           VALUES ($1,$2,$3,$4,$5,'active',$6,NULL,now(),now()) ON CONFLICT (career_url) DO NOTHING RETURNING id`,
          [b.company || b.slug, b.domain, b.ats, b.slug, b.careerUrl, TAG]);
        id = r.rows[0]?.id || null;
      }
    }
    if (APPLY && id) await q(`INSERT INTO discovered_boards (company_id, tag, ats, slug, ads, outcome) VALUES ($1,$2,$3,$4,$5,$6)
                               ON CONFLICT (company_id) DO NOTHING`, [id, TAG, b.ats, b.slug, b.ads, outcome]);
  }
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | ${TAG} | ${ads.length} ads -> ${boards.size} boards on supported platforms`);
  console.log('ats              boards    ads   new  held  reactivated');
  for (const [ats, v] of Object.entries(per).sort((a, b) => b[1].ads - a[1].ads))
    console.log(`${ats.padEnd(16)} ${String(v.boards).padStart(6)} ${String(v.ads).padStart(6)} ${String(v.new).padStart(5)} ${String(v.held).padStart(5)} ${String(v.reactivated).padStart(12)}`);
  console.log(`skipped: ${skipped.noLink} no apply link | ${skipped.unparsed} not an ATS link (employer site / email) | unsupported: ${JSON.stringify(skipped.unsupported)}`);
  await pool.end(); process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
