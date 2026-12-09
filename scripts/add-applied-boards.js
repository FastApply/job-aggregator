#!/usr/bin/env node
/**
 * Add the job boards our own users applied through but we do not hold, and re-queue the ones we
 * hold that carry no jobs.
 *
 * WHY. An application export is ground truth about demand: every row is a board a real user reached
 * and applied on. Checked 2026-09-16 against 2,378 applications, prod was missing 46 of those boards
 * outright, and 70 more existed with zero postings. Both are silent gaps — nothing in the crawl loop
 * looks for a board it has never heard of, and a company with no jobs looks the same as a quiet one.
 *
 * Each candidate is PROBED before anything is written: a board that no longer answers is not worth a
 * row, and adding dead slugs is how the failed-board pile grew in the first place. Workable is the
 * exception the probe cannot settle — it 429s this IP on every request — so those are added on the
 * strength of the application itself and left for the unlocker path to crawl.
 *
 * Writes STAGING only. Prod gets them from the promoter, which is the one path that writes there.
 *
 *   node scripts/add-applied-boards.js apps.jsonl              # shadow: probe and report
 *   APPLY=1 node scripts/add-applied-boards.js apps.jsonl      # write staging
 *
 * Env: APPLY, DB (staging), PROD_URL, REQUEUE_EMPTY=0 to skip the empty-board pass.
 */
const fs = require('fs');
const { Pool } = require('pg');

const APPLY = process.env.APPLY === '1';
const REQUEUE_EMPTY = process.env.REQUEUE_EMPTY !== '0';
const DB = process.env.DB || 'postgres://codev@localhost:5432/jobs_local';
const PROD_URL = process.env.PROD_URL || fs.readFileSync(`${process.env.HOME}/.fastapply-database-url`, 'utf8').trim();
const UA = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', accept: 'application/json, text/xml, */*' };
const enc = encodeURIComponent;
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** board + the ATS's own job id, from an apply link or a posting link. */
function parse(u) {
  let x; try { x = new URL(u); } catch { return null; }
  const host = x.hostname.toLowerCase().replace(/^www\./, '');
  const p = x.pathname.split('/').filter(Boolean).map(dec);
  const sub = host.split('.')[0];
  const lc = (s) => String(s || '').toLowerCase();
  if (host === 'apply.workable.com' && p[0]) { const i = p.indexOf('j'); return { ats: 'workable', slug: lc(p[0]), id: i >= 0 ? lc(p[i + 1]) : null }; }
  if (host === 'jobs.workable.com') return { ats: 'workable', slug: null, id: p[0] === 'view' ? lc(p[1]) : null };
  if (host === 'jobs.ashbyhq.com' && p[0]) return { ats: 'ashby', slug: lc(p[0]), id: lc(p[1]) };
  if (host === 'jobs.lever.co' && p[0]) return { ats: 'lever', slug: lc(p[0]), id: lc(p[1]) };
  if (host.endsWith('greenhouse.io')) { const s = p[0] === 'embed' ? lc(x.searchParams.get('for')) : lc(p[0]); const i = p.indexOf('jobs'); return { ats: 'greenhouse', slug: s, id: i >= 0 ? lc(p[i + 1]) : lc(x.searchParams.get('gh_jid')) }; }
  if (host.endsWith('.applytojob.com')) { const i = p.indexOf('apply'); return { ats: 'jazzhr', slug: sub, id: i >= 0 ? lc(p[i + 1]) : null }; }
  if (host.endsWith('.breezy.hr')) { const i = p.indexOf('p'); return { ats: 'breezy', slug: sub, id: i >= 0 ? lc(p[i + 1]).split('-')[0] : null }; }
  if (host.endsWith('.bamboohr.com')) { const i = p.indexOf('careers'); return { ats: 'bamboohr', slug: sub, id: i >= 0 ? lc(p[i + 1]) : lc(x.searchParams.get('id')) }; }
  if (host.endsWith('.pinpointhq.com')) { const i = p.indexOf('postings'); return { ats: 'pinpoint', slug: sub, id: i >= 0 ? lc(p[i + 1]) : null }; }
  if (host.endsWith('.recruitee.com')) return { ats: 'recruitee', slug: sub, id: lc(p[p.length - 1]) };
  return null;
}

// Same endpoints the adapters read, one cheap list call each.
const arr = (pick) => (t) => { const d = JSON.parse(t); const v = pick(d); return Array.isArray(v) ? v.length : -1; };
const PROBES = {
  greenhouse: { url: (s) => `https://boards-api.greenhouse.io/v1/boards/${enc(s)}/jobs`, count: arr((d) => d.jobs) },
  ashby:      { url: (s) => `https://api.ashbyhq.com/posting-api/job-board/${enc(s)}`, count: arr((d) => d.jobs) },
  lever:      { url: (s) => `https://api.lever.co/v0/postings/${enc(s)}?mode=json`, count: arr((d) => d) },
  breezy:     { url: (s) => `https://${enc(s)}.breezy.hr/json`, init: { redirect: 'manual' }, count: arr((d) => d) },
  jazzhr:     { url: (s) => `https://${enc(s)}.applytojob.com/apply/jobs.json`, count: arr((d) => (Array.isArray(d) ? d : d.jobs)) },
  bamboohr:   { url: (s) => `https://${enc(s)}.bamboohr.com/careers/list`, init: { redirect: 'manual' }, count: arr((d) => d.result) },
  pinpoint:   { url: (s) => `https://${enc(s)}.pinpointhq.com/postings.json`, count: arr((d) => d.data) },
  recruitee:  { url: (s) => `https://${enc(s)}.recruitee.com/api/offers`, count: arr((d) => d.offers) },
  workable:   { url: (s) => `https://apply.workable.com/api/v3/accounts/${enc(s)}/jobs`, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '', location: [], department: [], worktype: [], remote: [] }) }, count: (t) => { const d = JSON.parse(t); return typeof d.total === 'number' ? d.total : (Array.isArray(d.results) ? d.results.length : -1); } },
};
const CAREER_URL = {
  greenhouse: (s) => `https://boards.greenhouse.io/${s}`, ashby: (s) => `https://jobs.ashbyhq.com/${s}`,
  lever: (s) => `https://jobs.lever.co/${s}`, workable: (s) => `https://apply.workable.com/${s}`,
  breezy: (s) => `https://${s}.breezy.hr`, jazzhr: (s) => `https://${s}.applytojob.com`,
  bamboohr: (s) => `https://${s}.bamboohr.com/careers`, pinpoint: (s) => `https://${s}.pinpointhq.com`,
  recruitee: (s) => `https://${s}.recruitee.com`,
};

async function probe(ats, slug) {
  const p = PROBES[ats];
  if (!p) return { verdict: 'unknown', jobs: 0 };
  let res;
  try { res = await fetch(p.url(slug), { ...(p.init || {}), headers: { ...UA, ...((p.init || {}).headers || {}) }, signal: AbortSignal.timeout(25000) }); }
  catch { return { verdict: 'error', jobs: 0 }; }
  if ([404, 410, 422].includes(res.status) || (res.status >= 300 && res.status < 400)) return { verdict: 'dead', jobs: 0, status: res.status };
  if ([429, 403, 503].includes(res.status)) return { verdict: 'throttled', jobs: 0, status: res.status };
  if (!res.ok) return { verdict: 'error', jobs: 0, status: res.status };
  let n; try { n = p.count(await res.text()); } catch { return { verdict: 'error', jobs: 0, status: res.status }; }
  if (n < 0) return { verdict: 'error', jobs: 0, status: res.status };
  return { verdict: n > 0 ? 'live' : 'empty', jobs: n, status: res.status };
}

const pool = (url, ssl) => new Pool({ connectionString: url, max: 3, ...(ssl ? { ssl: { rejectUnauthorized: false } } : {}), statement_timeout: 120000 });

(async () => {
  const apps = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const staging = pool(DB, false);
  const prod = pool(PROD_URL, true);

  // 1. Boards the applications reached, with the name the user saw and when they last applied.
  const boards = new Map();
  for (const a of apps) {
    const d = parse(a.url);
    if (!d || !d.slug || !PROBES[d.ats]) continue;
    const k = `${d.ats}|${d.slug}`;
    const prev = boards.get(k);
    if (!prev || a.appliedAt > prev.lastApplied) boards.set(k, { ats: d.ats, slug: d.slug, name: a.company, lastApplied: a.appliedAt, apps: (prev?.apps || 0) + 1 });
    else prev.apps++;
  }
  const atsList = [...new Set([...boards.values()].map((b) => b.ats))];
  const slugs = [...new Set([...boards.values()].map((b) => b.slug))];

  const held = {};
  for (const [name, p] of [['staging', staging], ['prod', prod]]) {
    const { rows } = await p.query(
      `SELECT c.id, c.ats, lower(c.ats_slug) s, c.status, c.last_synced_at,
              (SELECT count(*) FROM jobs j WHERE j.company_id = c.id AND j.removed_at IS NULL) live
         FROM companies c WHERE c.ats = ANY($1::text[]) AND lower(c.ats_slug) = ANY($2::text[])`, [atsList, slugs]);
    held[name] = new Map();
    for (const r of rows) {
      const k = `${r.ats}|${r.s}`;
      const cur = held[name].get(k);
      // Prefer the row that is actually working: active first, then the one holding jobs.
      if (!cur || (cur.status !== 'active' && r.status === 'active') || (Number(r.live) > Number(cur.live))) held[name].set(k, r);
    }
  }

  const missing = [...boards.values()].filter((b) => !held.staging.has(`${b.ats}|${b.slug}`));
  const empty = [...boards.values()].filter((b) => { const h = held.staging.get(`${b.ats}|${b.slug}`); return h && Number(h.live) === 0; });
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | ${boards.size} boards used by applications | ${missing.length} not in staging | ${empty.length} held but empty\n`);

  // 2. Probe both sets, a few at a time per host.
  async function probeAll(list, label) {
    const out = [];
    let i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (i < list.length) { const b = list[i++]; out.push({ ...b, ...(await probe(b.ats, b.slug)) }); }
    }));
    const t = out.reduce((m, r) => ((m[r.verdict] = (m[r.verdict] || 0) + 1), m), {});
    console.log(`  ${label}: ${JSON.stringify(t)}`);
    return out;
  }
  const missingProbed = await probeAll(missing, 'missing boards');
  const emptyProbed = REQUEUE_EMPTY ? await probeAll(empty, 'empty boards') : [];

  // A probe that says live is proof. Workable cannot be probed from here (it 429s every request),
  // but the application itself is proof the board existed, so throttled workable still counts.
  const worthAdding = missingProbed.filter((r) => r.verdict === 'live' || r.verdict === 'empty' || (r.ats === 'workable' && r.verdict === 'throttled'));
  const dead = missingProbed.filter((r) => r.verdict === 'dead');
  console.log(`\n  to add: ${worthAdding.length} (${worthAdding.reduce((n, r) => n + r.jobs, 0)} jobs on the ones that answered) | dead, skipped: ${dead.length}`);
  for (const r of worthAdding.slice(0, 15)) console.log(`    ${(`${r.ats}/${r.slug}`).padEnd(42)} ${String(r.jobs).padStart(4)} jobs  ${r.verdict}`);

  const requeue = emptyProbed.filter((r) => r.verdict === 'live');
  if (REQUEUE_EMPTY) {
    console.log(`\n  empty boards that DO serve jobs: ${requeue.length} of ${emptyProbed.length} (${requeue.reduce((n, r) => n + r.jobs, 0)} jobs)`);
    for (const r of requeue.slice(0, 15)) {
      const h = held.staging.get(`${r.ats}|${r.slug}`);
      console.log(`    ${(`${r.ats}/${r.slug}`).padEnd(42)} ${String(r.jobs).padStart(4)} jobs  staging status=${h.status}`);
    }
  }

  if (!APPLY) { console.log('\nSHADOW — nothing written. Re-run with APPLY=1.'); await staging.end(); await prod.end(); return; }

  let added = 0;
  for (const r of worthAdding) {
    const careerUrl = CAREER_URL[r.ats](r.slug);
    const res = await staging.query(
      `INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', 'user_applications', NULL, NOW(), NOW())
       ON CONFLICT (career_url) DO UPDATE SET updated_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [r.name || r.slug, (() => { try { return new URL(careerUrl).host; } catch { return null; } })(), r.ats, r.slug, careerUrl]);
    if (res.rows[0]?.inserted) added++;
  }
  console.log(`\n  companies added to staging: ${added}`);

  // Re-queue an empty board by clearing its claim stamp: the crawler orders NULLS FIRST, so it is
  // picked up on the next pass. A retired one is reactivated first — the probe just proved it alive.
  let requeued = 0;
  for (const r of requeue) {
    const h = held.staging.get(`${r.ats}|${r.slug}`);
    const res = await staging.query(
      `UPDATE companies SET status = 'active', error_message = NULL, last_synced_at = NULL, updated_at = NOW()
        WHERE id = $1 AND (status <> 'active' OR last_synced_at IS NOT NULL)`, [h.id]);
    requeued += res.rowCount;
  }
  console.log(`  empty boards re-queued for the crawlers: ${requeued}`);
  await staging.end(); await prod.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
