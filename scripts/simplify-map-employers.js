#!/usr/bin/env node
/**
 * Persist what Simplify's API says each employer in the corpus actually is.
 *
 * WHY. Three passes have now probed this corpus (resolve-simplify-companies.js, then
 * resolve-simplify-workday-oracle.js) and each threw its answers away, keeping only the companies it
 * created. So every follow-up question — which postings sit on a board we already crawl, which are on
 * a platform we cannot read at all — has needed another 23,089 API calls to re-derive. This stores
 * the mapping once.
 *
 * It is also the thing that decides whether per-POSTING resolution is worth doing. A posting on a
 * board we crawl needs no API call: our own crawler fetches it from the employer with a real apply
 * URL, a description and ongoing refresh. Only postings whose board we cannot reach are worth
 * spending a request on, and this table is what separates the two.
 *
 * One request per EMPLOYER (23,089), not per posting (1,809,998).
 *
 *   node scripts/simplify-map-employers.js                  # build/extend the map
 *   LIMIT=500 node scripts/simplify-map-employers.js        # bounded trial
 *
 * Writes simplify_employer_platform(company_id, company_name, platform, ats, slug, postings,
 * crawlable, resolved_at). Re-running only probes employers not already mapped, so it resumes.
 *
 * Env: LIMIT, CONCURRENCY (10), DELAY_MS (80), DUMP_TABLE (simplify_load2), LOCAL_URL.
 */
const { Pool } = require('pg');
const { Agent, setGlobalDispatcher } = require('undici');
setGlobalDispatcher(new Agent({ connections: 96, keepAliveTimeout: 30000 }));

const LOCAL_URL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
const LIMIT = parseInt(process.env.LIMIT || '0', 10);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '10', 10);
const DELAY_MS = parseInt(process.env.DELAY_MS || '80', 10);
const DUMP_TABLE = (process.env.DUMP_TABLE || 'simplify_load2').replace(/[^a-z0-9_]/gi, '');
const H = { origin: 'https://simplify.jobs', referer: 'https://simplify.jobs/',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => Number(v).toLocaleString();

// Simplify's tracked_obj prefix -> the ats our adapters answer to. Only platforms whose slug shape
// matches what the adapter expects; the rest are recorded with ats NULL so the map still says what
// the employer is, without claiming we can crawl it.
const PREFIX_TO_ATS = {
  ashbyhq: 'ashby', greenhouse: 'greenhouse', lever: 'lever', smartrecruiters: 'smartrecruiters',
  jazzhr: 'jazzhr', rippling: 'rippling', bamboohr: 'bamboohr', breezy: 'breezy', jobvite: 'jobvite',
  pinpointhq: 'pinpoint', recruitee: 'recruitee', teamtailor: 'teamtailor', workable: 'workable',
  // Added 2026-09-24, both verified through our own adapters before being allowed in:
  //   taleo           drhorton -> 576 jobs, tenet -> 100, massanf -> 639   (slug IS the tenant)
  //   successfactors  jobs.gxo.com -> 276, careers.cintas.com -> 2,000     (slug IS the host, which
  //                   is exactly what that adapter takes: https://{host}/sitemap.xml)
  taleo: 'taleo',
  successfactors: 'successfactors',
  icims: 'icims',
  // workday and oraclecloud are deliberately absent: tracked_obj names the career SITE, not the
  // tenant, so the slug here is unusable. scripts/resolve-simplify-workday-oracle.js recovers those
  // by following the click redirect instead.
};

(async () => {
  const db = new Pool({ connectionString: LOCAL_URL, max: 4, statement_timeout: 300000 });
  await db.query(`
    CREATE TABLE IF NOT EXISTS simplify_employer_platform (
      company_id   text PRIMARY KEY,
      company_name text,
      platform     text,
      ats          text,
      slug         text,
      postings     int,
      crawlable    boolean NOT NULL DEFAULT false,
      resolved_at  timestamptz NOT NULL DEFAULT now())`);

  const { rows: targets } = await db.query(`
    WITH c AS (
      SELECT payload->>'company_id' AS cid,
             min(payload->>'company_name') AS name,
             count(*) AS postings,
             min(payload->>'posting_id') AS pid
        FROM ${DUMP_TABLE}
       WHERE payload->>'company_id' IS NOT NULL AND payload->>'posting_id' IS NOT NULL
       GROUP BY 1)
    SELECT c.* FROM c
     WHERE NOT EXISTS (SELECT 1 FROM simplify_employer_platform m WHERE m.company_id = c.cid)
     ORDER BY c.postings DESC
     ${LIMIT ? `LIMIT ${LIMIT}` : ''}`);
  console.log(`employers to map: ${n(targets.length)} (largest first, so the posting-weighted answer lands early)\n`);

  const stats = { done: 0, errors: 0 };
  let i = 0;
  const rows = [];

  async function flush() {
    if (!rows.length) return;
    const batch = rows.splice(0, rows.length);
    const vals = [];
    const params = [];
    batch.forEach((r, k) => {
      const b = k * 7;
      vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`);
      params.push(r.cid, r.name, r.platform, r.ats, r.slug, r.postings, r.crawlable);
    });
    await db.query(
      `INSERT INTO simplify_employer_platform (company_id, company_name, platform, ats, slug, postings, crawlable)
       VALUES ${vals.join(',')} ON CONFLICT (company_id) DO NOTHING`, params);
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < targets.length) {
      const t = targets[i++];
      try {
        const r = await fetch(`https://api.simplify.jobs/v2/job-posting/:id/${t.pid}/company`,
          { headers: H, signal: AbortSignal.timeout(25000) });
        const j = r.ok ? await r.json() : {};
        const tracked = String(j.tracked_obj || '');
        const platform = tracked.split(':')[0] || null;
        const rest = tracked.slice((platform || '').length + 1);
        const ats = PREFIX_TO_ATS[platform] || null;
        // The slug is everything before the first '/' — the employer's board id on that platform.
        const slug = ats ? (rest.split('/')[0] || null) : null;
        rows.push({ cid: t.cid, name: t.name, platform, ats, slug, postings: Number(t.postings), crawlable: !!ats });
        stats.done++;
      } catch { stats.errors++; }
      if (rows.length >= 200) await flush();
      if (stats.done % 500 === 0) {
        process.stdout.write(`\r  mapped ${n(stats.done)}/${n(targets.length)} | errors ${n(stats.errors)}   `);
      }
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  }));
  await flush();

  console.log(`\r  mapped ${n(stats.done)} | errors ${n(stats.errors)}          \n`);
  const { rows: summary } = await db.query(`
    SELECT coalesce(platform,'(none)') platform, crawlable, count(*) employers, sum(postings) postings
      FROM simplify_employer_platform GROUP BY 1,2 ORDER BY 4 DESC LIMIT 20`);
  console.log('platform          crawlable   employers      postings');
  for (const s of summary) {
    console.log(`  ${s.platform.padEnd(16)} ${String(s.crawlable).padEnd(9)} ${n(s.employers).padStart(9)} ${n(s.postings).padStart(13)}`);
  }
  const { rows: [tot] } = await db.query(
    `SELECT sum(postings) FILTER (WHERE crawlable) AS on_crawlable, sum(postings) FILTER (WHERE NOT crawlable) AS not_crawlable
       FROM simplify_employer_platform`);
  console.log(`\n  postings on boards we CAN crawl : ${n(tot.on_crawlable || 0)}  <- our crawlers fetch these, no API calls needed`);
  console.log(`  postings we cannot reach        : ${n(tot.not_crawlable || 0)}  <- only these are worth per-posting resolution`);
  await db.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
