#!/usr/bin/env node
/**
 * Recover Workday and Oracle employers from the Simplify corpus by following its click-through URL.
 *
 * SHADOW BY DEFAULT. Nothing is written unless APPLY=1.
 *
 * WHY THIS EXISTS. scripts/resolve-simplify-companies.js rejects workday and oraclecloud, and it is
 * right to: `tracked_obj` gives the CAREER SITE, not the tenant. "workday:cvmc/..." looks like a
 * tenant and is not — the tenant is uvmhealth, cvmc is one of its sites. Feeding cvmc to the adapter
 * fails discovery outright, and a wrong tenant is worse than none: it creates a company row that can
 * never sync. That accounted for 2,933 workday + 274 oraclecloud employers left behind, the single
 * largest unresolved group in the corpus.
 *
 * WHAT MAKES IT RECOVERABLE. The same API response carries `url`, a Simplify click-tracker. Asked
 * without following redirects it answers with the employer's REAL posting URL in Location:
 *
 *   workday:cvmc/Diagnostic-Imaging...      -> uvmhealth.wd1.myworkdayjobs.com/cvmc/job/...
 *   workday:northface_careers/The-North...  -> vfc.wd5.myworkdayjobs.com/northface_careers/job/...
 *   oraclecloud:hcxg/16067                  -> hcxg.fa.em2.oraclecloud.com/.../sites/CX_1/job/16067
 *
 * which is tenant + wdNum + site for Workday, and tenant + region + site for Oracle — exactly what
 * each adapter needs. Verified live 2026-09-24 against the Workday API: uvmhealth/cvmc 67 jobs,
 * vfc/northface_careers 369, confluentmedical/Confluent_Medical 82, evotecgroup/Just_Bio 40.
 *
 * Two requests per EMPLOYER, not per posting — one posting stands for its whole company.
 *
 *   node scripts/resolve-simplify-workday-oracle.js                    # shadow
 *   LIMIT=200 node scripts/resolve-simplify-workday-oracle.js          # bounded trial
 *   APPLY=1 node scripts/resolve-simplify-workday-oracle.js            # write
 *
 * Workday needs its wdNum/site recorded or the adapter falls back to the discovery that just failed,
 * so the run also writes SITES_OUT (default /tmp/workday-sites-additions.js) — paste-ready entries
 * for src/adapters/workday-sites.js. Companies are created either way; without the entries their
 * first crawl relies on discovery and may come back empty.
 *
 * Env: APPLY, LIMIT, CONCURRENCY (6), DELAY_MS (150), DUMP_TABLE (simplify_load2), SITES_OUT,
 *      CHECKPOINT (/tmp/simplify-wd-oracle.checkpoint), LOCAL_URL.
 */
const fs = require('fs');
const { Pool } = require('pg');
const { Agent, setGlobalDispatcher } = require('undici');
setGlobalDispatcher(new Agent({ connections: 64, keepAliveTimeout: 30000 }));

const LOCAL_URL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
const APPLY = process.env.APPLY === '1';
const LIMIT = parseInt(process.env.LIMIT || '0', 10);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '6', 10);
const DELAY_MS = parseInt(process.env.DELAY_MS || '150', 10);
const DUMP_TABLE = (process.env.DUMP_TABLE || 'simplify_load2').replace(/[^a-z0-9_]/gi, '');
const SITES_OUT = process.env.SITES_OUT || '/tmp/workday-sites-additions.js';
const CHECKPOINT = process.env.CHECKPOINT || '/tmp/simplify-wd-oracle.checkpoint';
const H = { origin: 'https://simplify.jobs', referer: 'https://simplify.jobs/',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => Number(v).toLocaleString();

/** tenant + wdNum + site, or tenant.region.site — read off the employer URL the tracker redirects to. */
function parseDestination(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);

  // {tenant}.wd{N}.myworkdayjobs.com/{site}/job/... — also /en-US/{site}/job/...
  let m = host.match(/^([a-z0-9-]+)\.wd(\d+)\.myworkdayjobs\.com$/);
  if (m) {
    const site = parts[0] && /^[a-z]{2}-[A-Z]{2}$/.test(parts[0]) ? parts[1] : parts[0];
    if (!site || site === 'job') return null;
    return { ats: 'workday', slug: m[1], wdNum: Number(m[2]), site,
      careerUrl: `https://${m[1]}.wd${m[2]}.myworkdayjobs.com/${site}` };
  }
  // wd{N}.myworkdaysite.com/recruiting/{tenant}/{site}/job/...
  m = host.match(/^wd(\d+)\.myworkdaysite\.com$/);
  if (m && parts[0] === 'recruiting' && parts[1] && parts[2]) {
    return { ats: 'workday', slug: parts[1].toLowerCase(), wdNum: Number(m[1]), site: parts[2],
      careerUrl: `https://${parts[1].toLowerCase()}.wd${m[1]}.myworkdayjobs.com/${parts[2]}` };
  }
  // {tenant}.fa.{region}.oraclecloud.com/hcmUI/CandidateExperience/en/sites/{site}/job/...
  m = host.match(/^([a-z0-9-]+)\.fa\.([a-z0-9]+)\.oraclecloud\.com$/);
  if (m) {
    const site = (u.pathname.match(/\/sites\/([^/?#]+)/) || [])[1];
    if (!site) return null;
    return { ats: 'oracle', slug: `${m[1]}.${m[2]}.${site}`,
      careerUrl: `https://${host}/hcmUI/CandidateExperience/en/sites/${site}` };
  }
  return null;
}

async function resolveOne(postingId) {
  const r = await fetch(`https://api.simplify.jobs/v2/job-posting/:id/${postingId}/company`,
    { headers: H, signal: AbortSignal.timeout(25000) });
  if (!r.ok) return { err: `api ${r.status}` };
  const j = await r.json();
  const tracked = String(j.tracked_obj || '');
  if (!/^(workday|oraclecloud):/.test(tracked)) return { skip: tracked.split(':')[0] || 'none' };
  if (!j.url) return { err: 'no click url' };
  // redirect: manual — the Location header IS the answer; following it wastes a page load.
  const c = await fetch(j.url, { headers: H, redirect: 'manual', signal: AbortSignal.timeout(25000) });
  const loc = c.headers.get('location');
  if (!loc) return { err: `no redirect (${c.status})` };
  const parsed = parseDestination(loc);
  return parsed ? { parsed } : { err: 'unparsed destination' };
}

(async () => {
  const db = new Pool({ connectionString: LOCAL_URL, max: 4, statement_timeout: 300000 });

  const { rows: known } = await db.query(
    "SELECT ats, lower(ats_slug) AS slug FROM companies WHERE ats IN ('workday','oracle') AND ats_slug IS NOT NULL");
  const haveBoard = new Set(known.map((k) => `${k.ats}|${k.slug}`));
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | already hold ${n(haveBoard.size)} workday/oracle boards`);

  let done = new Set();
  try { done = new Set(JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'))); } catch { /* first run */ }
  if (done.size) console.log(`resuming: ${n(done.size)} employers already probed`);

  const { rows: targets } = await db.query(`
    SELECT DISTINCT ON (payload->>'company_id')
           payload->>'company_id' AS cid, payload->>'company_name' AS name, payload->>'posting_id' AS pid
      FROM ${DUMP_TABLE}
     WHERE payload->>'posting_id' IS NOT NULL
     ORDER BY payload->>'company_id'
     ${LIMIT ? `LIMIT ${LIMIT}` : ''}`);
  const work = targets.filter((t) => !done.has(t.cid));
  console.log(`employers to probe: ${n(work.length)}\n`);

  const stats = { probed: 0, notWdOracle: 0, errors: 0, alreadyHave: 0, newBoards: 0, created: 0 };
  const skipBy = {};
  const found = new Map();   // ats|slug -> { ...parsed, name }
  let i = 0;

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < work.length) {
      const t = work[i++];
      try {
        const r = await resolveOne(t.pid);
        stats.probed++;
        if (r.skip) { stats.notWdOracle++; skipBy[r.skip] = (skipBy[r.skip] || 0) + 1; }
        else if (r.err) stats.errors++;
        else {
          const key = `${r.parsed.ats}|${r.parsed.slug.toLowerCase()}`;
          if (haveBoard.has(key)) stats.alreadyHave++;
          else if (!found.has(key)) { found.set(key, { ...r.parsed, name: t.name }); stats.newBoards++; }
        }
        done.add(t.cid);
      } catch { stats.errors++; }
      if (stats.probed % 250 === 0) {
        process.stdout.write(`\r  probed ${n(stats.probed)}/${n(work.length)} | new boards ${n(stats.newBoards)} | have ${n(stats.alreadyHave)} | other platform ${n(stats.notWdOracle)} | err ${n(stats.errors)}   `);
        if (APPLY) { try { fs.writeFileSync(CHECKPOINT, JSON.stringify([...done])); } catch { /* ignore */ } }
      }
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  }));
  if (APPLY) { try { fs.writeFileSync(CHECKPOINT, JSON.stringify([...done])); } catch { /* ignore */ } }

  console.log(`\n\nresult:`);
  console.log(`  employers probed      : ${n(stats.probed)}`);
  console.log(`  not workday/oracle    : ${n(stats.notWdOracle)}  ${JSON.stringify(skipBy)}`);
  console.log(`  errors                : ${n(stats.errors)}`);
  console.log(`  board already held    : ${n(stats.alreadyHave)}`);
  console.log(`  NEW boards ${APPLY ? 'created' : 'to create'}   : ${n(stats.newBoards)}`);
  const byAts = {};
  for (const v of found.values()) byAts[v.ats] = (byAts[v.ats] || 0) + 1;
  console.log(`  by ats                : ${JSON.stringify(byAts)}\n`);
  for (const v of [...found.values()].slice(0, 12)) {
    console.log(`    ${v.ats.padEnd(8)} ${v.slug.padEnd(28)} ${v.wdNum ? `wd${v.wdNum}/${v.site}`.padEnd(30) : ''.padEnd(30)} ${String(v.name || '').slice(0, 26)}`);
  }

  // Workday entries, written whether or not we are applying: the tenant->wdNum/site mapping is the
  // durable finding here and is worth keeping even from a shadow run.
  const wd = [...found.values()].filter((v) => v.ats === 'workday');
  if (wd.length) {
    const body = wd.sort((a, b) => a.slug.localeCompare(b.slug))
      .map((v) => `  ${/^[a-z][a-z0-9]*$/.test(v.slug) ? v.slug : `'${v.slug}'`}: { wdNum: ${v.wdNum}, sites: [${JSON.stringify(v.site)}] },`).join('\n');
    fs.writeFileSync(SITES_OUT,
      `// ${wd.length} tenants recovered from the Simplify corpus on ${new Date().toISOString().slice(0, 10)}\n`
      + `// by following its click-through redirect to the employer's own Workday URL. Paste into\n`
      + `// WORKDAY_SITES in src/adapters/workday-sites.js — without these the adapter falls back to\n`
      + `// discovery, which is exactly what fails for these tenants.\n${body}\n`);
    console.log(`\n  workday site entries written: ${SITES_OUT} (${wd.length} tenants)`);
  }

  if (!APPLY) { console.log('\nSHADOW — nothing written to the database. Re-run with APPLY=1.'); await db.end(); return; }

  for (const v of found.values()) {
    try {
      const res = await db.query(
        `INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,'active','simplify_wd_oracle',NULL,NOW(),NOW())
         ON CONFLICT (career_url) DO NOTHING RETURNING id`,
        [v.name || v.slug, (() => { try { return new URL(v.careerUrl).host; } catch { return null; } })(),
          v.ats, v.slug, v.careerUrl]);
      if (res.rowCount) stats.created++;
    } catch (e) { console.log(`  insert failed ${v.ats}/${v.slug}: ${e.message.slice(0, 60)}`); }
  }
  console.log(`\n  companies created: ${n(stats.created)}`);
  await db.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
