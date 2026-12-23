#!/usr/bin/env node
'use strict';
/**
 * Fill our employers' company facts from what the job boards say about them (owner's decision
 * 2026-12-14): size, headcount, industry, H-1B sponsorship, funding, and the website where we have
 * none. Logos stay with scripts/logo-review/agg-logos.js.
 *
 *   node scripts/enrich-employers-from-boards.js            # dry run: counts + data/company-facts/plan.csv
 *   APPLY=1 node scripts/enrich-employers-from-boards.js    # write production employers
 *
 * Reads the pulled payloads in staging (agg_raw, scripts/pull-aggregators-local.js) and joins BOARD
 * TO BOARD, never name to name: each posting's URL names its board (greenhouse/acme,
 * acme.wd5.myworkdayjobs.com) with the same rules that created our companies
 * (map-aggregators-local.js ATS_CASE/SLUG_CASE, and src/utils/new-ats-urls.js for the 2026-12-08
 * platforms). Simplify links to its own pages, so it goes through simplify_employer_platform, as in
 * agg-logos.js. A board found in our companies gives the employer behind it.
 *
 * Writes only EMPTY fields, each with the source it came from (size_source, industry_source, ...);
 * the UPDATE re-checks emptiness, so nothing anyone set is overwritten. The website fills
 * employers.domain only where it is empty or still the board's guess (domain_source 'board'), and
 * only with a host isEmployerHost accepts, as board-page-facts does.
 *
 * Env: APPLY, SOURCES (default all below), REUSE_CACHE (1: reuse each source's cached board rows;
 *      auto: reuse unless the source was pulled since the cache was written),
 *      LOCAL_URL (staging), DATABASE_URL or ~/.fastapply-database-url (prod).
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { ATS_CASE, SLUG_CASE } = require('./map-aggregators-local');
const { boardFromUrl, HOST_SQL_REGEX } = require('../src/utils/new-ats-urls');
const { boardOnParsedPlatform, PARSED_HOST_SQL_REGEX } = require('./lib/board-from-url');
const { isEmployerHost } = require('../src/enrich/board-page');
const facts = require('../src/utils/company-facts');
const { makePool } = require('./logo-review/lib');

const APPLY = process.env.APPLY === '1';
const LOCAL_URL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
const OUT = path.resolve(__dirname, '..', 'data', 'company-facts', 'plan.csv');
const n = (v) => Number(v).toLocaleString();

// source -> posting URL and the raw fact expressions on agg_raw.payload. Every fact is optional.
const SOURCES = {
  resumly: {
    url: "payload->>'url'",
    size: "payload->>'linkedin_org_size'",
    headcount: "coalesce(payload->>'linkedin_org_employees', payload#>>'{org,org_linkedin_headcount}')",
    industry: "coalesce(payload->>'linkedin_org_industry', payload#>>'{org,org_linkedin_industry}')",
    funding_total: "payload->>'org_crunchbase_total_investment'",
  },
  aiapply: { url: "payload->>'url'", industry: "payload->>'company_industry'", website: "payload->>'company_url'" },
  sprout: {
    url: "payload->>'postingUrl'", size: "payload->>'companySize'", headcount: "payload->>'companySize'",
    industry: "payload->>'industry'", h1b_yes: "(payload->>'h1b') = 'true'",
  },
  hirelayer: {
    url: "payload->>'url'", website: "payload#>>'{company,domain}'",
    h1b_yes: "(payload->>'sponsorship_status') IN ('offered', 'h1b_likely')",
  },
  // tsenta: a company record on every hit. sizeBuckets uses LinkedIn's ranges ("2001-5000"); h1bSponsor
  // is stated per company, so only a true counts as a yes (a false is not proof it never sponsors).
  tsenta: {
    url: "payload->>'url'", size: "payload#>>'{company,sizeBuckets,0}'",
    website: "coalesce(payload#>>'{company,domain}', payload->>'companyWebsite')",
    // company.stage: seed, series_b, public, ... (company-facts.js tsentaFundingStage). company.segment
    // looks like an industry but is a company TYPE (public_company, mid_size), so it is not read.
    funding_stage: "payload#>>'{company,stage}'",
    h1b_yes: "(payload#>>'{company,h1bSponsor}') = 'true'",
  },
  // TrueUp (pulled until its account was suspended 2026-12; 385k postings kept): the employer's domain.
  trueup: { url: "payload->>'url'", website: "payload->>'normalized_domain'" },
};
const FACT_COLS = ['size', 'headcount', 'industry', 'website', 'funding_stage', 'funding_total'];
const wanted = (process.env.SOURCES || [...Object.keys(SOURCES), 'simplify'].join(',')).split(',').map((s) => s.trim());

/**
 * Facts per board from one URL-keyed source: rows { ats, slug, <facts>, n, h1b_yes }.
 * newPlatforms = true: the rows on the 2026-12-08 platforms' hosts, one per URL (ATS_CASE files them
 * under 'direct', keyed by host, which would merge every employer on a shared host); the caller
 * names their boards with new-ats-urls.js boardFromUrl, as map-aggregators-local.js does.
 */
function boardSql(src, { newPlatforms = false } = {}) {
  const f = SOURCES[src];
  // Brackets: a bare `payload#>>'{a,b}'::text` casts the path literal, not the result.
  const cols = FACT_COLS.map((c) => `(${f[c] || 'NULL'})::text AS ${c}`).join(', ');
  const modes = FACT_COLS.map((c) => `mode() WITHIN GROUP (ORDER BY ${c}) FILTER (WHERE ${c} IS NOT NULL AND ${c} <> '') AS ${c}`).join(', ');
  return `
    WITH r AS (SELECT ${f.url} AS url, NULL::text AS company_name, ${cols}, (${f.h1b_yes || 'false'}) AS h1b_yes
                 FROM agg_raw WHERE source = '${src}'),
    b AS (SELECT r.*, lower(split_part(regexp_replace(url,'^https?://(www\\.)?','','i'),'/',1)) AS host,
                 regexp_replace(split_part(split_part(url,'?',1),'#',1),'^https?://(www\\.)?','','i') AS bare
            FROM r WHERE url ~ '^https?://'),
    a AS (SELECT b.*, ${ATS_CASE} AS ats FROM b),
    s AS (SELECT a.*, ${SLUG_CASE} AS slug FROM a WHERE ats IS NOT NULL)
    SELECT ${newPlatforms ? 'url' : 'ats, slug'}, ${modes}, count(*) AS n, count(*) FILTER (WHERE h1b_yes) AS h1b_yes
      FROM s
     WHERE ${newPlatforms ? "ats = 'direct' AND host ~ $1" : "ats <> 'direct'"}
     GROUP BY ${newPlatforms ? 'url' : 'ats, slug'}`;
}

const add = (map, key, item) => (map.get(key) || map.set(key, []).get(key)).push(item);

async function main() {
  const local = new Pool({ connectionString: LOCAL_URL, max: 2, statement_timeout: 0 });
  const prod = makePool();
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} | sources: ${wanted.join(', ')}\n`);

  // 1. Facts per board, per source, from staging.
  const byBoard = new Map();   // "ats|slug" -> [{ source, size, headcount, industry, website, funding_total, n, h1b_yes, ... }]
  for (const src of wanted.filter((s) => SOURCES[s])) {
    const t = Date.now();
    // A source's per-board rows are cached (data/company-facts/cache-<source>.json): the big sources take
    // half an hour each, and REUSE_CACHE=1 lets a rerun after a fix skip the ones already read.
    // v2 (2026-12-23): rows carry funding_stage and the parsed platforms' rows (parsedRows), so a v1
    // cache, which has neither, is never reused.
    const cacheFile = path.join(path.dirname(OUT), `cache-v2-${src}.json`);
    let rows, newRows, parsedRows;
    // REUSE_CACHE=auto (the promote cycle): reuse a source's cache unless something was pulled from
    // it after the cache was written, so a cycle only re-reads the sources that changed.
    let reuse = process.env.REUSE_CACHE === '1' && fs.existsSync(cacheFile);
    if (process.env.REUSE_CACHE === 'auto' && fs.existsSync(cacheFile)) {
      const { rows: [m] } = await local.query('SELECT max(last_fetched_at) AS t FROM agg_raw WHERE source = $1', [src]);
      reuse = !m.t || new Date(m.t) <= fs.statSync(cacheFile).mtime;
    }
    if (reuse) {
      ({ rows, newRows, parsedRows } = JSON.parse(fs.readFileSync(cacheFile, 'utf8')));
      console.log(`  ${src.padEnd(9)} (from cache ${cacheFile})`);
    } else {
      ({ rows } = await local.query(boardSql(src)));
      ({ rows: newRows } = await local.query(boardSql(src, { newPlatforms: true }), [HOST_SQL_REGEX]));
      ({ rows: parsedRows } = await local.query(boardSql(src, { newPlatforms: true }), [PARSED_HOST_SQL_REGEX]));
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ rows, newRows, parsedRows }));
    }
    let boards = 0;
    for (const r of rows) { add(byBoard, `${r.ats}|${String(r.slug).toLowerCase()}`, { source: src, ...r }); boards++; }
    // A 2026-12-08 platform: the URL parser names the board; postings of one board are summed here.
    const perBoard = new Map();
    // Paycom, BrassRing, ReachMee, Avature, ...: scripts/lib/board-from-url.js names those boards.
    const urlRows = [...newRows.map((r) => [r, boardFromUrl(r.url)]), ...(parsedRows || []).map((r) => [r, boardOnParsedPlatform(r.url)])];
    for (const [r, b] of urlRows) {
      if (!b) continue;
      const k = `${b.ats}|${b.slug.toLowerCase()}`;
      const cur = perBoard.get(k);
      if (!cur) perBoard.set(k, { ...r, n: Number(r.n), h1b_yes: Number(r.h1b_yes) });
      else { cur.n += Number(r.n); cur.h1b_yes += Number(r.h1b_yes); for (const c of FACT_COLS) if (cur[c] == null && r[c] != null) cur[c] = r[c]; }
    }
    for (const [k, r] of perBoard) { add(byBoard, k, { source: src, ...r }); boards++; }
    console.log(`  ${src.padEnd(9)} ${n(boards)} boards (${Math.round((Date.now() - t) / 1000)}s)`);
  }
  if (wanted.includes('simplify')) {
    const { rows } = await local.query(`
      SELECT p.ats, lower(p.slug) AS slug, count(*) AS n,
             mode() WITHIN GROUP (ORDER BY r.payload->>'company_size') FILTER (WHERE coalesce(r.payload->>'company_size','') <> '') AS size,
             mode() WITHIN GROUP (ORDER BY r.payload->>'funding_stage') FILTER (WHERE coalesce(r.payload->>'funding_stage','') <> '') AS funding_stage,
             max(r.payload->>'funding_total') FILTER (WHERE coalesce(r.payload->>'funding_total','') <> '') AS funding_total,
             bool_or((r.payload->>'sponsors_h1b')::boolean) FILTER (WHERE r.payload->>'sponsors_h1b' IN ('true','false')) AS h1b_company
        FROM agg_raw r JOIN simplify_employer_platform p ON p.company_id = r.payload->>'company_id'
       WHERE r.source = 'simplify' AND p.crawlable AND p.ats IS NOT NULL AND p.slug IS NOT NULL
       GROUP BY 1, 2`);
    for (const r of rows) add(byBoard, `${r.ats}|${r.slug}`, { source: 'simplify', ...r });
    console.log(`  simplify  ${n(rows.length)} boards (via simplify_employer_platform)`);
  }
  console.log(`  boards with any fact: ${n(byBoard.size)}`);

  // 2. Our boards and the employers behind them, in pages (the tunnel's statement_timeout is short).
  const employerOf = new Map();   // "ats|slug" -> employer_id
  let last = 0;
  for (;;) {
    const { rows } = await prod.query(`SELECT id, ats, lower(ats_slug) AS slug, employer_id FROM companies
       WHERE id > $1 AND employer_id IS NOT NULL AND ats IS NOT NULL AND ats_slug IS NOT NULL ORDER BY id LIMIT 20000`, [last]);
    if (!rows.length) break;
    for (const r of rows) { const k = `${r.ats}|${r.slug}`; if (byBoard.has(k) && !employerOf.has(k)) employerOf.set(k, r.employer_id); }
    last = rows[rows.length - 1].id;
  }
  console.log(`  of those, boards we hold with an employer: ${n(employerOf.size)}`);

  // LinkedIn's industry names, as the sources that use them (Resumly, aiapply) wrote them this run.
  // Sprout's industry counts only when it is one of these (company-facts.js industry()).
  const linkedInIndustries = new Set();
  for (const list of byBoard.values()) for (const r of list) {
    if (r.source === 'resumly' || r.source === 'aiapply') { const v = facts.industry(r.industry); if (v) linkedInIndustries.add(v); }
  }
  console.log(`  LinkedIn industry names seen: ${n(linkedInIndustries.size)}`);

  // 3. One value per field per employer, over all its boards' sources.
  const cand = new Map();   // employer_id -> { field: [{source, value, n}] , h1b: {company:[], yes:0} }
  for (const [k, emp] of employerOf) {
    const c = cand.get(emp) || { fields: {}, h1b: { company: [], postingsYes: 0 } };
    for (const r of byBoard.get(k)) {
      const push = (field, value) => { if (value !== null && value !== undefined) (c.fields[field] = c.fields[field] || []).push({ source: r.source, value, n: Number(r.n) }); };
      push('size_bucket', facts.sizeBucket(r.size));
      push('headcount', r.source === 'resumly' ? facts.headcount(r.headcount) : r.source === 'sprout' ? facts.headcount(r.headcount, { bucketFloorsAreNotCounts: true }) : null);
      push('industry', facts.industry(r.industry, r.source === 'sprout' ? linkedInIndustries : null));
      push('funding_stage', r.source === 'tsenta' ? facts.tsentaFundingStage(r.funding_stage) : facts.fundingStage(r.funding_stage));
      push('funding_total_usd', facts.fundingTotal(r.funding_total));
      const host = facts.websiteHost(r.website);
      push('domain', host && isEmployerHost(host) ? host : null);
      if (r.h1b_company === true || r.h1b_company === false) c.h1b.company.push(r.h1b_company);
      c.h1b.postingsYes += Number(r.h1b_yes || 0);
    }
    cand.set(emp, c);
  }

  // 4. What our employers already have, and what this run would fill.
  const ids = [...cand.keys()];
  const have = new Map();
  const { rows: [m] } = await prod.query(`SELECT count(*)::int AS n FROM information_schema.columns
                                            WHERE table_name = 'employers' AND column_name = 'size_bucket'`);
  const migrated = m.n > 0;
  if (!migrated) {
    if (APPLY) throw new Error('employers has no fact columns: apply migrations/0029_employers_company_facts.sql first (npm run db:migrate).');
    console.log('  (migration 0029 not applied yet: counted as if every fact column were empty)');
  }
  const factCols = migrated ? 'size_bucket, headcount, industry, h1b_sponsor, funding_stage, funding_total_usd, ' : '';
  for (let i = 0; i < ids.length; i += 5000) {
    const { rows } = await prod.query(`SELECT id, ${factCols}domain, domain_source FROM employers WHERE id = ANY($1::int[])`, [ids.slice(i, i + 5000)]);
    for (const r of rows) have.set(r.id, { size_bucket: null, headcount: null, industry: null, h1b_sponsor: null, funding_stage: null, funding_total_usd: null, ...r });
  }
  const plan = { size_bucket: [], headcount: [], industry: [], h1b_sponsor: [], funding_stage: [], funding_total_usd: [], domain: [] };
  for (const [emp, c] of cand) {
    const h = have.get(emp);
    if (!h) continue;
    for (const field of ['size_bucket', 'headcount', 'industry', 'funding_stage', 'funding_total_usd']) {
      if (h[field] !== null && h[field] !== undefined) continue;
      const p = facts.pick(field, c.fields[field] || []);
      if (p) plan[field].push({ id: emp, v: p.value, src: p.source });
    }
    if (!h.domain || h.domain_source === 'board') {
      const p = facts.pick('domain', c.fields.domain || []);
      if (p && p.value !== h.domain) plan.domain.push({ id: emp, v: p.value, src: p.source });
    }
    if (h.h1b_sponsor === null || h.h1b_sponsor === undefined) {
      const v = facts.h1bSponsor(c.h1b);
      if (v !== null) plan.h1b_sponsor.push({ id: emp, v, src: c.h1b.company.length ? 'simplify' : 'postings' });
    }
  }
  console.log(`\nemployers matched: ${n(cand.size)}. Would fill (empty fields only):`);
  for (const [field, list] of Object.entries(plan)) {
    const bySrc = list.reduce((o, x) => ((o[x.src] = (o[x.src] || 0) + 1), o), {});
    console.log(`  ${field.padEnd(18)} ${n(list.length).padStart(8)}   ${JSON.stringify(bySrc)}`);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ['employer_id,field,value,source', ...Object.entries(plan).flatMap(([f, l]) => l.map((x) => `${x.id},${f},"${String(x.v).replace(/"/g, '""')}",${x.src}`))].join('\n'));
  console.log(`  plan: ${OUT}`);

  if (!APPLY) { console.log('\nDRY RUN: nothing written. APPLY=1 to write.'); await local.end(); await prod.end(); return; }

  // 5. Write, fill-only, each field with its source. The WHERE re-checks emptiness at write time.
  const COLS = {
    size_bucket: ['size_bucket', 'size_source', 'text'], headcount: ['headcount', 'size_source', 'int'],
    industry: ['industry', 'industry_source', 'text'], h1b_sponsor: ['h1b_sponsor', 'h1b_source', 'boolean'],
    funding_stage: ['funding_stage', 'funding_source', 'text'], funding_total_usd: ['funding_total_usd', 'funding_source', 'bigint'],
  };
  for (const [field, list] of Object.entries(plan)) {
    let done = 0;
    for (let i = 0; i < list.length; i += 1000) {
      const part = list.slice(i, i + 1000);
      let r;
      if (field === 'domain') {
        r = await prod.query(`UPDATE employers e SET domain = v.v, domain_source = 'feed:' || v.src, updated_at = now()
            FROM jsonb_to_recordset($1::jsonb) AS v(id int, v text, src text)
           WHERE e.id = v.id AND (e.domain IS NULL OR e.domain_source = 'board')`, [JSON.stringify(part)]);
      } else {
        const [col, srcCol, type] = COLS[field];
        // headcount shares size_source; it never overwrites a size_source another field set.
        const setSrc = field === 'headcount' ? `${srcCol} = coalesce(e.${srcCol}, v.src)` : `${srcCol} = v.src`;
        r = await prod.query(`UPDATE employers e SET ${col} = v.v, ${setSrc}, facts_at = now(), updated_at = now()
            FROM jsonb_to_recordset($1::jsonb) AS v(id int, v ${type}, src text)
           WHERE e.id = v.id AND e.${col} IS NULL`, [JSON.stringify(part)]);
      }
      done += r.rowCount;
    }
    console.log(`  wrote ${field}: ${n(done)}`);
  }
  await local.end();
  await prod.end();
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { SOURCES, boardSql };
