#!/usr/bin/env node
/**
 * Seed the boards we are missing from a fleet slug export (slugs.json, schema 2:
 * { counts, ats: { <ats>: [slug, ...] }, gone: {...} }). Only the `ats` (live) lists are read;
 * `gone` is ignored — those boards were already dead on the machine that exported them.
 *
 * Restricted to the ATS the fleet actually crawls (the worker's findDueForSync allowlist plus the
 * local partitions in launch-local-crawlers.sh) and to the slug FORMAT each adapter's fetchJobs()
 * expects. The file stores some platforms as full hosts, so those are transformed:
 *   workday      2020companies.wd1.myworkdayjobs.com  -> tenant "2020companies" (pod is re-discovered)
 *   oraclecloud  cbdt.fa.us2.oraclecloud.com          -> ats "oracle", slug "cbdt.us2"
 *   teamtailor   42t.teamtailor.com / x.na.teamtailor.com -> "42t" / "x.na"; custom-domain boards
 *                (career.acme.com) are SKIPPED — the adapter only reads {slug}.teamtailor.com.
 * Skipped platforms: comeet (file holds display names,
 * adapter needs uid:token), and everything with no adapter (dark, paycom, ukg, usajobs, ...).
 *
 * "Missing" is judged per ATS on lower(ats_slug); for oracle the tenant.region prefix of every
 * oracle/oraclecloud row counts as held, and for teamtailor the host of career_url counts too, so
 * the legacy rows stored in odd shapes do not get a duplicate.
 *
 * Writes STAGING only, status=active with last_synced_at NULL so the claim query takes them first.
 * Prod gets them from the promoter once they carry jobs.
 *
 *   node scripts/import-fleet-slugs.js ~/Downloads/slugs.json            # shadow: report only
 *   APPLY=1 node scripts/import-fleet-slugs.js ~/Downloads/slugs.json    # write staging
 *
 * PROBE=1 hits each missing board's list endpoint first and writes only the ones that answer, so a
 * stale source (Common Crawl's host graph keeps every host it ever saw) cannot refill the failed
 * pile. Live-but-empty boards ARE written: empty today is not dead. Dead ones are logged to
 * <file>.dead.jsonl for the record.
 *
 * GONE_FROM=<other slugs.json> skips boards that export lists under `gone` — another fleet already
 * watched them die, so they need no probe of ours. Measured 2026-09-29 on the Common Crawl pull:
 * the first 200 breezy hosts were 75% dead and many of those were in the fleet export's gone list.
 *
 * OUT_CSV=<file> writes the boards that survive dedupe (and the probe) to a CSV in the column
 * order seed-companies.js reads, instead of inserting. Use it for the VPS: dedupe against staging
 * here to cut probe volume, then load the CSV there with a server-side (ats, slug) anti-join.
 *
 * SKIP_DEAD=<a.dead.jsonl,b.dead.jsonl> skips boards an earlier PROBE run already found dead, so
 * overlapping sources (successive Common Crawl releases) are not re-probed.
 *
 * Env: APPLY, PROBE, OUT_CSV, SKIP_DEAD, PROBE_CONCURRENCY (default 16), GONE_FROM, DATABASE_URL (default local
 *      jobs_local), ATS (comma list to restrict).
 */
const fs = require('fs');
const { Pool } = require('pg');

const FILE = process.argv[2];
const APPLY = process.env.APPLY === '1';
const DB = process.env.DATABASE_URL || 'postgres://codev@localhost:5432/jobs_local';
const ONLY = process.env.ATS ? new Set(process.env.ATS.split(',').map((s) => s.trim())) : null;
const PROBE = process.env.PROBE === '1';
const OUT_CSV = process.env.OUT_CSV || '';
const csvCell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const PROBE_CONCURRENCY = parseInt(process.env.PROBE_CONCURRENCY || '16', 10);
const UA = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', accept: 'application/json, application/rss+xml, text/xml, text/html, */*' };

if (!FILE && require.main === module) { console.error('Usage: node scripts/import-fleet-slugs.js <slugs.json>'); process.exit(1); }

const host = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
const bare = (s) => (/^[A-Za-z0-9._-]+$/.test(s) ? s : null);

// file key -> { ats, slug(fileSlug) -> our slug or null, url(slug, fileSlug) -> career_url }
const MAP = {
  greenhouse:      { ats: 'greenhouse',      slug: bare, url: (s) => `https://boards.greenhouse.io/${s}` },
  ashby:           { ats: 'ashby',           slug: bare, url: (s) => `https://jobs.ashbyhq.com/${s}` },
  lever:           { ats: 'lever',           slug: bare, url: (s) => `https://jobs.lever.co/${s}` },
  breezy:          { ats: 'breezy',          slug: bare, url: (s) => `https://${s}.breezy.hr` },
  smartrecruiters: { ats: 'smartrecruiters', slug: bare, url: (s) => `https://careers.smartrecruiters.com/${s}` },
  bamboohr:        { ats: 'bamboohr',        slug: bare, url: (s) => `https://${s}.bamboohr.com/careers` },
  jazzhr:          { ats: 'jazzhr',          slug: bare, url: (s) => `https://${s}.applytojob.com` },
  recruitee:       { ats: 'recruitee',       slug: bare, url: (s) => `https://${s}.recruitee.com` },
  pinpoint:        { ats: 'pinpoint',        slug: bare, url: (s) => `https://${s}.pinpointhq.com` },
  personio:        { ats: 'personio',        slug: bare, url: (s) => `https://${s}.jobs.personio.com` },
  paylocity:       { ats: 'paylocity',       slug: bare, url: (s) => `https://recruiting.paylocity.com/recruiting/jobs/All/${s}` },
  jobvite:         { ats: 'jobvite',         slug: bare, url: (s) => `https://jobs.jobvite.com/${s}` },
  rippling:        { ats: 'rippling',        slug: bare, url: (s) => `https://ats.rippling.com/${s}/jobs` },
  // "tbe" is Taleo Business Edition (x.tbe.taleo.net/{portal}/ats/...), a product the adapter cannot read.
  taleo:           { ats: 'taleo',           slug: (s) => (s.toLowerCase() === 'tbe' ? null : bare(s)), url: (s) => `https://${s}.taleo.net` },
  icims:           { ats: 'icims',           slug: bare, url: (s) => `https://${s}.icims.com` },
  // Paused on both fleets (403-blocks direct access); imported 2026-09-28 on request for the unlocker path.
  workable:        { ats: 'workable',        slug: bare, url: (s) => `https://apply.workable.com/${s}` },
  // bare tenant; the adapter probes zohorecruit .com/.in/.eu/.com.au/.ca/.jp itself, so the URL is a human default
  zoho:            { ats: 'zoho',            slug: bare, url: (s) => `https://${s}.zohorecruit.com` },
  successfactors:  { ats: 'successfactors',  slug: (s) => (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s) ? s.toLowerCase() : null), url: (s) => `https://${s}` },
  workday:         { ats: 'workday',
                     slug: (s) => (/^[a-z0-9_-]+\.wd\d+\.myworkdayjobs\.com$/i.test(s) ? s.split('.')[0] : null),
                     url: (s, f) => `https://${f.toLowerCase()}` },
  oraclecloud:     { ats: 'oracle',
                     // tenant must start with a letter: "2Feexs" is a %2F-encoding artifact, not a tenant.
                     slug: (s) => { const m = /^([a-z][a-z0-9-]*)\.fa\.([a-z0-9]+)\.oraclecloud\.com$/i.exec(s); return m ? `${m[1]}.${m[2]}` : null; },
                     url: (s) => { const [t, r] = s.split('.'); return `https://${t}.fa.${r}.oraclecloud.com/hcmUI`; } },
  teamtailor:      { ats: 'teamtailor',
                     slug: (s) => (/^[a-z0-9-]+(\.[a-z]{2,3})?\.teamtailor\.com$/i.test(s) ? s.slice(0, -'.teamtailor.com'.length) : null),
                     url: (s) => `https://${s}.teamtailor.com` },
};

// ── probes ───────────────────────────────────────────────────────────────────────────────────
// One cheap request per board against the SAME endpoint its adapter reads first. Returns
// { live, jobs } — jobs is -1 when the endpoint answers but does not enumerate.
const enc = encodeURIComponent;
const jsonLen = (pick) => (t) => { const v = pick(JSON.parse(t)); return Array.isArray(v) ? v.length : -1; };
const countTag = (re) => (t) => (t.match(re) || []).length;
const PROBES = {
  greenhouse:      { url: (s) => `https://boards-api.greenhouse.io/v1/boards/${enc(s)}/jobs`, count: jsonLen((d) => d.jobs) },
  ashby:           { url: (s) => `https://api.ashbyhq.com/posting-api/job-board/${enc(s)}`, count: jsonLen((d) => d.jobs) },
  lever:           { url: (s) => `https://api.lever.co/v0/postings/${enc(s)}?mode=json`, count: jsonLen((d) => d) },
  breezy:          { url: (s) => `https://${enc(s)}.breezy.hr/json`, count: jsonLen((d) => d) },
  // jobs.json answers 404 for live tenants too; /apply is 200 for a tenant and 302 -> info.jazzhr.com for none
  jazzhr:          { url: (s) => `https://${enc(s)}.applytojob.com/apply`, require: /applytojob|jazz/i, count: () => -1 },
  bamboohr:        { url: (s) => `https://${enc(s)}.bamboohr.com/careers/list`, count: jsonLen((d) => d.result) },
  pinpoint:        { url: (s) => `https://${enc(s)}.pinpointhq.com/postings.json`, count: jsonLen((d) => d.data) },
  recruitee:       { url: (s) => `https://${enc(s)}.recruitee.com/api/offers`, count: jsonLen((d) => d.offers) },
  smartrecruiters: { url: (s) => `https://api.smartrecruiters.com/v1/companies/${enc(s)}/postings?limit=1`, count: (t) => { const d = JSON.parse(t); return typeof d.totalFound === 'number' ? d.totalFound : -1; } },
  workable:        { url: (s) => `https://apply.workable.com/api/v3/accounts/${enc(s)}/jobs`, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '', location: [], department: [], worktype: [], remote: [] }) }, count: (t) => { const d = JSON.parse(t); return typeof d.total === 'number' ? d.total : -1; } },
  rippling:        { url: (s) => `https://api.rippling.com/platform/api/ats/v1/board/${enc(s)}/jobs`, count: jsonLen((d) => d) },
  teamtailor:      { url: (s) => `https://${enc(s)}.teamtailor.com/jobs.rss`, require: /<rss/i, count: countTag(/<item>/g) },
  personio:        { url: (s) => `https://${enc(s)}.jobs.personio.de/xml`, require: /<workzag-jobs|<position/i, count: countTag(/<position>/g) },
  // a live tenant with nothing published serves an EMPTY <sitemapindex/>; only a missing tenant errors
  taleo:           { url: (s) => `https://${enc(s)}.taleo.net/careersection/sitemap.jss`, require: /sitemapindex|<url/i, count: () => -1 },
  icims:           { url: (s) => `https://${enc(s)}.icims.com/jobs/search?ss=1`, follow: true, require: /icims/i, count: () => -1 },
  successfactors:  { url: (s) => `https://${s}/sitemap.xml`, follow: true, require: /<url/i, count: () => -1 },
  // an unknown slug is redirected to www.jobvite.com/support/...?invalid=1 (a 200 page that says
  // "Jobvite"), so where the request ends up decides it, as in the adapter
  jobvite:         { url: (s) => `https://jobs.jobvite.com/${enc(s)}`, follow: true, rejectFinal: /\/\/www\.jobvite\.com\/|[?&]invalid=1/, count: () => -1 },
  // an unknown GUID still answers 200 with a 4.6 KB shell that says "Paylocity"; only a real board
  // carries the window.pageData blob the adapter parses. Paylocity 429s under load, so it is probed
  // two at a time and an answer still rate-limited after backoff is left out, not counted live.
  paylocity:       { url: (s) => `https://recruiting.paylocity.com/recruiting/jobs/All/${enc(s)}`, follow: true, require: /window\.pageData/, conc: 2, strict429: true, count: () => -1 },
  // adapter walks these in turn; a tenant lives on exactly one of them
  // every regional domain answers 200 for every name, so only the body marker says which one is
  // the tenant's; the page is a 1-2 MB SPA shell, hence the longer timeout
  zoho:            { urls: (s) => ['com', 'in', 'eu', 'com.au', 'ca', 'jp'].map((d) => `https://${enc(s)}.zohorecruit.${d}/jobs/Careers`), follow: true, require: /id="jobs"/, timeout: 45000, count: () => -1 },
  // pod comes from the career_url host, site is discovered later — reachable tenant root is enough
  workday:         { fromUrl: (u) => `${u}/robots.txt`, require: /./, count: () => -1 },
  // 302s to its own /sites/<site> on the same host; a missing tenant has no DNS at all
  oracle:          { fromUrl: (u) => `${u}/CandidateExperience/`, follow: true, count: () => -1 },
};
// Redirects are NOT followed unless a probe says so: on the subdomain platforms an unknown tenant
// 3xxs to the vendor's marketing site (personio.com, info.jazzhr.com), which is a 200 that says
// nothing about the board. A 3xx off the tenant host therefore counts as dead.

async function probeOne(ats, row) {
  const p = PROBES[ats];
  if (!p) return { live: true, jobs: -1, note: 'no probe' };
  const urls = p.urls ? p.urls(row.slug) : [p.fromUrl ? p.fromUrl(row.careerUrl) : p.url(row.slug)];
  let last = 'error';
  for (const url of urls) {
    let res, text;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(url, { ...(p.init || {}), headers: { ...UA, ...((p.init || {}).headers || {}) },
          redirect: p.follow ? 'follow' : 'manual', signal: AbortSignal.timeout(p.timeout || 20000) });
        if (res.status !== 429 || attempt >= 3) break;
        const ra = Number(res.headers.get('retry-after'));
        await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 3000 * (attempt + 1)));
      } catch { res = null; break; }
    }
    if (!res) { last = 'error'; continue; }
    if (res.status === 429) return p.strict429 ? { live: false, unknown: true, jobs: 0, note: 'rate limited' }
                                               : { live: true, jobs: -1, note: 'rate limited' };      // still unknown after backoff: keep
    if (res.status >= 300 && res.status < 400) { last = `redirect ${res.headers.get('location') || ''}`.trim(); continue; }
    if (!res.ok) { last = `http ${res.status}`; continue; }
    if (p.rejectFinal && p.rejectFinal.test(res.url || '')) { last = `redirected to ${res.url}`; continue; }
    try { text = await res.text(); } catch { last = 'body timeout'; continue; }
    if (p.require && !p.require.test(text)) { last = 'wrong body'; continue; }
    try { return { live: true, jobs: p.count(text) }; } catch { last = 'unparseable'; }
  }
  return { live: false, jobs: 0, note: last };
}

async function probeAll(ats, rows) {
  const live = []; const dead = []; let empty = 0; let i = 0;
  const conc = Math.min((PROBES[ats] && PROBES[ats].conc) || PROBE_CONCURRENCY, PROBE_CONCURRENCY);
  let unknown = 0;
  await Promise.all(Array.from({ length: Math.min(conc, rows.length) }, async () => {
    while (i < rows.length) {
      const row = rows[i++];
      const v = await probeOne(ats, row);
      if (v.live) { live.push(row); if (v.jobs === 0) empty++; } else if (v.unknown) unknown++; else dead.push({ ...row, why: v.note });
      if ((live.length + dead.length) % 200 === 0) process.stderr.write(`\r  ${ats}: probed ${live.length + dead.length}/${rows.length}, live ${live.length}`);
    }
  }));
  if (rows.length >= 200) process.stderr.write('\n');
  if (unknown) console.log(`  ${ats}: ${unknown} left out, still rate-limited after backoff (rerun to retry them)`);
  return { live, dead, empty };
}

async function main() {
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (data.schema !== 2 || !data.ats) throw new Error('expected a schema-2 slugs.json with an `ats` map');
  const deadBefore = new Set();                      // "ats|lower slug" from earlier probe runs
  for (const f of (process.env.SKIP_DEAD || '').split(',').filter(Boolean)) {
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!l) continue;
      try { const d = JSON.parse(l); deadBefore.add(`${d.ats}|${String(d.slug).toLowerCase()}`); } catch { /* skip */ }
    }
  }
  const gone = {};                                   // file key -> Set(lower slug) known dead elsewhere
  if (process.env.GONE_FROM) {
    const g = JSON.parse(fs.readFileSync(process.env.GONE_FROM, 'utf8')).gone || {};
    for (const [key, list] of Object.entries(g)) {
      if (!MAP[key]) continue;
      gone[key] = new Set(list.map((f) => MAP[key].slug(String(f))).filter(Boolean).map((x) => x.toLowerCase()));
    }
  }
  const pool = new Pool({ connectionString: DB, max: 2 });

  const totals = { inserted: 0, missing: 0, unmappable: 0, dead: 0, empty: 0 };
  const csv = OUT_CSV ? fs.createWriteStream(OUT_CSV) : null;
  if (csv) csv.write('company_name,ats,ats_slug,career_url,domain,status\n');
  const deadLog = PROBE ? fs.createWriteStream(`${FILE}.dead.jsonl`, { flags: 'a' }) : null;
  const skippedPlatforms = Object.keys(data.ats).filter((k) => !MAP[k]);
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | ${DB.replace(/\/\/.*@/, '//…@')} | file generated ${data.generated_at}\n`);
  console.log(`ats              file   held  missing  unmappable${PROBE ? '   dead  empty' : ''}  inserted`);

  for (const [key, cfg] of Object.entries(MAP)) {
    if (ONLY && !ONLY.has(cfg.ats) && !ONLY.has(key)) continue;
    const list = data.ats[key] || [];
    if (!list.length) continue;

    // Everything we already hold for this platform, in every shape it was ever stored in.
    const labels = cfg.ats === 'oracle' ? ['oracle', 'oraclecloud'] : [cfg.ats];
    const { rows: held } = await pool.query(
      'SELECT lower(ats_slug) s, lower(career_url) u FROM companies WHERE ats = ANY($1) AND ats_slug IS NOT NULL', [labels]);
    const seen = new Set();
    for (const r of held) {
      seen.add(r.s);
      if (cfg.ats === 'oracle') {
        seen.add(r.s.split('.').slice(0, 2).join('.'));
        const m = /^https?:\/\/([a-z0-9-]+)\.fa\.([a-z0-9]+)\.oraclecloud\.com/.exec(r.u);
        if (m) seen.add(`${m[1]}.${m[2]}`);
      }
      if (cfg.ats === 'teamtailor') {
        const m = /^https?:\/\/([^/]+)\.teamtailor\.com/.exec(r.u);
        if (m) seen.add(m[1]);
      }
    }

    const rows = [];
    let unmappable = 0; let knownGone = 0;
    for (const f of list) {
      const slug = cfg.slug(String(f));
      if (!slug) { unmappable++; continue; }
      const k = slug.toLowerCase();
      if (seen.has(k)) continue;
      if (gone[key] && gone[key].has(k)) { knownGone++; continue; }
      if (deadBefore.has(`${cfg.ats}|${k}`)) { knownGone++; continue; }
      seen.add(k);                                    // also dedups within the file (1HUDDLE / 1Huddle)
      const careerUrl = cfg.url(slug, String(f));
      rows.push({ ats: cfg.ats, slug, careerUrl, domain: host(careerUrl) || slug });
    }

    let dead = knownGone; let empty = 0;
    if (PROBE && rows.length) {
      const r = await probeAll(cfg.ats, rows);
      dead += r.dead.length; empty = r.empty;
      for (const d of r.dead) deadLog.write(JSON.stringify({ ats: d.ats, slug: d.slug, why: d.why }) + '\n');
      rows.length = 0; rows.push(...r.live);
    }

    let inserted = 0;
    if (csv) {
      for (const r of rows) csv.write([r.slug, r.ats, r.slug, r.careerUrl, r.domain, 'active'].map(csvCell).join(',') + '\n');
      inserted = rows.length;
    } else if (APPLY) {
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const vals = []; const params = [];
        chunk.forEach((r, j) => {
          const b = j * 5;
          vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},'active','fleet_slugs',NULL,NOW(),NOW())`);
          params.push(r.slug, r.domain, r.ats, r.slug, r.careerUrl);
        });
        const res = await pool.query(
          `INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin,
                                  last_synced_at, created_at, updated_at)
           VALUES ${vals.join(',')}
           ON CONFLICT (career_url) DO NOTHING`, params);
        inserted += res.rowCount;
      }
    }
    totals.missing += rows.length + dead; totals.unmappable += unmappable; totals.inserted += inserted; totals.dead += dead; totals.empty += empty;
    console.log(`${cfg.ats.padEnd(16)} ${String(list.length).padStart(5)} ${String(held.length).padStart(6)} ${String(rows.length + dead).padStart(8)} ${String(unmappable).padStart(11)}${PROBE ? ` ${String(dead).padStart(6)} ${String(empty).padStart(6)}` : ''} ${String(APPLY || csv ? inserted : '-').padStart(9)}`);
    if (!APPLY && rows.length) console.log(`    e.g. ${rows.slice(0, 3).map((r) => r.slug).join(', ')}`);
  }

  console.log(`\nmissing ${totals.missing} | unmappable ${totals.unmappable}${PROBE ? ` | dead ${totals.dead} (${FILE}.dead.jsonl) | live-but-empty ${totals.empty}` : ''} | ${csv ? 'to csv' : 'inserted'} ${APPLY || csv ? totals.inserted : 0}${APPLY || csv ? '' : ' (shadow — set APPLY=1 to write)'}`);
  if (deadLog) deadLog.end();
  if (csv) { await new Promise((r) => csv.end(r)); console.log(`wrote ${totals.inserted} boards -> ${OUT_CSV} (nothing inserted)`); }
  console.log(`not imported (no adapter or not crawled): ${skippedPlatforms.join(', ')}`);
  await pool.end();
}

if (require.main === module) main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
module.exports = { MAP, probeOne };
