#!/usr/bin/env node
/**
 * Fill company logos from the employer WEBSITE the aggregators hand us, for boards whose source
 * gives a website but no logo (aiapply company_url, TrueUp normalized_domain, Hirelayer
 * company.domain, Platsbanken employer.url).
 *
 *   node scripts/logo-review/domain-logos.js            # dry run: counts + data/logo/domain-logos.csv
 *   APPLY=1 node scripts/logo-review/domain-logos.js    # write prod companies.logo_url
 *
 * Same rule as agg-logos.js: the join is BOARD to BOARD. A posting URL names the board, the same
 * row names the employer's website, and our company row is keyed on that board, so no name is
 * ever matched. The logo is then the icon the company publishes on its OWN site: its
 * apple-touch-icon or a large declared icon (180-512px renditions of the brand mark), never a
 * third-party favicon service.
 *
 * Refused before anything is written:
 *   - websites that are an ATS, job board or social site (the source gave a non-website);
 *   - a website most of a board's postings do not agree on (< MIN_AGREE), or one claimed by
 *     more than MAX_DOMAIN_BOARDS boards (a source default, not that employer);
 *   - .ico files and small icons (< MIN_PX when the size is readable, < MIN_BYTES otherwise);
 *   - any image whose bytes are served by more than MAX_SHARE different websites: a site
 *     builder's default icon (Wix, Squarespace, WordPress) is identical everywhere;
 *   - ATS-hosted icons (a careers site redirecting to its ATS).
 *
 * Websites are fetched once and remembered in staging (logo_domain_cache), so each run only
 * visits websites it has not seen (failures are retried after RETRY_DAYS). MAX_FETCH caps how
 * many new websites one run visits, highest-impact first, which keeps a cron run bounded.
 *
 * Env: APPLY, SOURCES, MAX_FETCH (4000), CONC (16), MIN_AGREE (0.6), MAX_DOMAIN_BOARDS (10),
 *      MAX_SHARE (3), MIN_PX (96), MIN_BYTES (1500), RETRY_DAYS (30), LOCAL_URL.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { makePool } = require('./lib.js');
const { declaredIcons, isAtsUrl } = require('./icon-scrape.js');
const { boardFromUrl } = require('../lib/board-from-url');

const ROOT = path.resolve(__dirname, '../..');
const OUT = path.join(ROOT, 'data', 'logo', 'domain-logos.csv');
const APPLY = process.env.APPLY === '1';
const LOCAL_URL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
const MAX_FETCH = parseInt(process.env.MAX_FETCH || '4000', 10);
const CONC = parseInt(process.env.CONC || '16', 10);
const MIN_AGREE = parseFloat(process.env.MIN_AGREE || '0.6');
const MAX_DOMAIN_BOARDS = parseInt(process.env.MAX_DOMAIN_BOARDS || '10', 10);
const MAX_SHARE = parseInt(process.env.MAX_SHARE || '3', 10);
const MIN_PX = parseInt(process.env.MIN_PX || '96', 10);
const MIN_BYTES = parseInt(process.env.MIN_BYTES || '1500', 10);
const RETRY_DAYS = parseInt(process.env.RETRY_DAYS || '30', 10);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

// source -> [posting url, employer website, employer name (parser hint)]
const SITE_SOURCES = {
  aiapply:     ["payload->>'url'", "payload->>'company_url'", "payload->>'company_name'"],
  trueup:      ["payload->>'url'", "payload->>'normalized_domain'", "payload->>'company_name'"],
  hirelayer:   ["payload->>'url'", "payload->'company'->>'domain'", "payload->>'organization_name'"],
  tsenta:      ["payload->>'url'", "coalesce(payload->'company'->>'domain', payload->>'companyWebsite')", "payload->>'companyName'"],
  platsbanken: ["payload->'application_details'->>'url'", "payload->'employer'->>'url'", "payload->'employer'->>'name'"],
};
const SOURCES = (process.env.SOURCES || Object.keys(SITE_SOURCES).join(',')).split(',').map((s) => s.trim()).filter((s) => SITE_SOURCES[s]);

// What counts as "no real logo" on our side (same as agg-logos.js).
const NEEDS_LOGO_SQL = `(logo_url IS NULL OR logo_url = '' OR logo_url ~ 'clearbit\\.com|gstatic\\.com/faviconV2|google\\.com/s2/favicons|sr-company-logo-prod')`;

// Not an employer's own website.
const NOT_A_SITE = /(^|\.)(linkedin|indeed|glassdoor|facebook|instagram|twitter|x|youtube|tiktok|google|goo|bit|ziprecruiter|monster|careerbuilder|simplyhired|dice|wellfound|angel|crunchbase|wikipedia|github|medium|notion|wix|squarespace|weebly|godaddysites|webflow|carrd|jobgether|builtin|ycombinator|workatastartup|otta|welcometothejungle|arbetsformedlingen|platsbanken|hirelayer|aiapply|trueup)\.[a-z.]+$/i;

function site(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  if (!s || /\s/.test(s)) return null;
  s = s.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return null;
  if (NOT_A_SITE.test(s) || isAtsUrl(`https://${s}/`)) return null;
  return s;
}

async function get(url, ms = 15000) {
  return fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
}

// Width of a PNG/GIF/WebP from its header; null when the format does not say cheaply.
function pixelWidth(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return buf.readUInt32BE(16);
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return buf.readUInt16LE(6);
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') return 1 + buf.readUIntLE(24, 3);
    if (kind === 'VP8 ') return buf.readUInt16LE(26) & 0x3fff;
    if (kind === 'VP8L') return 1 + (buf.readUInt16LE(21) & 0x3fff);
  }
  return null;
}
const looksLikeImage = (buf, type) => /image|svg/i.test(type)
  || (buf.length > 4 && (buf.readUInt32BE(0) === 0x89504e47 || buf[0] === 0xff && buf[1] === 0xd8 || buf.toString('ascii', 0, 4) === 'RIFF'));

// The company's own brand icon, or why there is none.
async function iconOf(domain) {
  let base = null, html = '';
  for (const start of [`https://${domain}/`, `https://www.${domain}/`]) {
    try {
      const r = await get(start);
      if (!r.ok) continue;
      base = r.url || start;
      html = (await r.text()).slice(0, 400000);
      break;
    } catch { /* try the next form */ }
  }
  if (!base) return { status: 'site unreachable' };
  if (isAtsUrl(base)) return { status: 'redirects to an ATS' };
  const cands = declaredIcons(html, base).filter((c) => !c.ico && (c.apple || c.px >= MIN_PX || /\.svg(\?|$)/i.test(c.url)));
  try { cands.push({ url: new URL('/apple-touch-icon.png', base).href, apple: true, px: 0 }); } catch { /* bad base */ }
  const seen = new Set();
  for (const c of cands) {
    if (!c.url || seen.has(c.url) || isAtsUrl(c.url)) continue;
    seen.add(c.url);
    try {
      const r = await get(c.url, 12000);
      if (!r.ok) continue;
      const type = r.headers.get('content-type') || '';
      const buf = Buffer.from(await r.arrayBuffer());
      if (!looksLikeImage(buf, type)) continue;
      const svg = /svg/i.test(type) || /\.svg(\?|$)/i.test(c.url);
      const px = svg ? null : pixelWidth(buf);
      if (px !== null && px < MIN_PX) continue;
      if (px === null && buf.length < (svg ? 300 : MIN_BYTES)) continue;
      return { status: 'ok', icon_url: c.url, sha1: crypto.createHash('sha1').update(buf).digest('hex'), bytes: buf.length };
    } catch { /* next candidate */ }
  }
  return { status: 'no usable icon' };
}

(async () => {
  const local = new Pool({ connectionString: LOCAL_URL, max: 2, statement_timeout: 0 });
  const prod = makePool();
  await local.query(`CREATE TABLE IF NOT EXISTS logo_domain_cache (
    domain text PRIMARY KEY, status text NOT NULL, icon_url text, sha1 text, bytes int, checked_at timestamptz NOT NULL DEFAULT now())`);

  // 1. Board -> website votes. Postings are first collapsed to one per (website, board-ish URL
  //    prefix) in SQL, so millions of aiapply rows become a few hundred thousand to parse.
  const votes = new Map();   // "ats|slug" -> Map(domain -> n)
  for (const s of SOURCES) {
    const [u, w, name] = SITE_SOURCES[s];
    const { rows } = await local.query(`
      SELECT min(${u}) AS url, ${w} AS site, min(${name}) AS name, count(*)::int AS n FROM agg_raw
       WHERE source = $1 AND ${u} ~ '^https?://' AND coalesce(${w}, '') <> ''
       GROUP BY ${w}, regexp_replace(split_part(${u},'?',1), '^https?://(www\\.)?([^/]+(/[^/]+){0,3}).*$', '\\2'),
                substring(${u} from '(?i)cid=([0-9a-f-]{36})')`, [s]);
    let used = 0;
    for (const r of rows) {
      const d = site(r.site);
      if (!d) continue;
      const b = boardFromUrl(r.url, { company: r.name });
      if (!b) continue;
      const k = `${b.ats}|${b.slug.toLowerCase()}`;
      if (!votes.has(k)) votes.set(k, new Map());
      const m = votes.get(k);
      m.set(d, (m.get(d) || 0) + r.n);
      used++;
    }
    console.log(`  ${s}: ${rows.length.toLocaleString()} posting groups, ${used.toLocaleString()} tied a board to a website`);
  }

  // 2. One website per board, only when the board's postings agree; drop websites claimed by too many boards.
  const boardSite = new Map();
  for (const [k, m] of votes) {
    const total = [...m.values()].reduce((a, v) => a + v, 0);
    const [d, n] = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
    if (n / total >= MIN_AGREE) boardSite.set(k, d);
  }
  const boardsPerSite = new Map();
  for (const d of boardSite.values()) boardsPerSite.set(d, (boardsPerSite.get(d) || 0) + 1);
  for (const [k, d] of boardSite) if (boardsPerSite.get(d) > MAX_DOMAIN_BOARDS) boardSite.delete(k);
  console.log(`boards with an agreed website: ${boardSite.size.toLocaleString()} (${new Set(boardSite.values()).size.toLocaleString()} websites)`);

  // 3. Our active companies without a real logo on those boards (paged: large table, short timeout).
  const need = new Map();   // "ats|slug" -> [company ids]
  let lastId = 0;
  for (;;) {
    const { rows: page } = await prod.query(
      `SELECT id, ats, lower(ats_slug) AS slug FROM companies
        WHERE id > $1 AND status = 'active' AND ats IS NOT NULL AND ats_slug IS NOT NULL AND ${NEEDS_LOGO_SQL}
        ORDER BY id LIMIT 20000`, [lastId]);
    if (!page.length) break;
    for (const r of page) {
      const k = `${r.ats}|${r.slug}`;
      if (boardSite.has(k)) (need.get(k) || need.set(k, []).get(k)).push(r.id);
    }
    lastId = page[page.length - 1].id;
  }
  const impact = new Map();   // domain -> companies it would fill
  for (const [k, ids] of need) { const d = boardSite.get(k); impact.set(d, (impact.get(d) || 0) + ids.length); }
  console.log(`our logo-less active companies on those boards: ${[...need.values()].reduce((a, v) => a + v.length, 0).toLocaleString()} (${impact.size.toLocaleString()} websites)`);

  // 4. Visit websites not yet in the cache (or failed long enough ago), highest impact first.
  const { rows: cached } = await local.query(
    `SELECT domain FROM logo_domain_cache WHERE domain = ANY($1::text[]) AND (status = 'ok' OR checked_at > now() - ($2 || ' days')::interval)`,
    [[...impact.keys()], String(RETRY_DAYS)]);
  const known = new Set(cached.map((r) => r.domain));
  const todo = [...impact.entries()].filter(([d]) => !known.has(d)).sort((a, b) => b[1] - a[1]).slice(0, MAX_FETCH).map(([d]) => d);
  console.log(`websites to visit this run: ${todo.length.toLocaleString()} (${known.size.toLocaleString()} already cached, cap ${MAX_FETCH})`);
  let i = 0, done = 0, okN = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (i < todo.length) {
      const d = todo[i++];
      const r = await iconOf(d);
      if (r.status === 'ok') okN++;
      await local.query(
        `INSERT INTO logo_domain_cache (domain, status, icon_url, sha1, bytes, checked_at) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (domain) DO UPDATE SET status = $2, icon_url = $3, sha1 = $4, bytes = $5, checked_at = now()`,
        [d, r.status, r.icon_url || null, r.sha1 || null, r.bytes || null]);
      if (++done % 250 === 0) process.stdout.write(`\r  visited ${done.toLocaleString()}/${todo.length.toLocaleString()}, ${okN.toLocaleString()} with an icon   `);
    }
  }));
  if (todo.length) console.log(`\r  visited ${todo.length.toLocaleString()} websites, ${okN.toLocaleString()} with an icon               `);

  // 5. Plan: cached icons, minus any image several unrelated websites serve (a builder default).
  const { rows: icons } = await local.query(
    `SELECT c.domain, c.icon_url FROM logo_domain_cache c
      WHERE c.status = 'ok' AND c.domain = ANY($1::text[])
        AND (SELECT count(*) FROM logo_domain_cache o WHERE o.sha1 = c.sha1 AND o.status = 'ok') <= $2`,
    [[...impact.keys()], MAX_SHARE]);
  const iconOfSite = new Map(icons.map((r) => [r.domain, r.icon_url]));
  const plan = [];
  for (const [k, ids] of need) {
    const d = boardSite.get(k); const icon = iconOfSite.get(d);
    if (!icon) continue;
    const [ats, slug] = k.split('|');
    for (const id of ids) plan.push({ id, ats, slug, domain: d, logo_url: icon });
  }
  const byAts = plan.reduce((m, p) => ((m[p.ats] = (m[p.ats] || 0) + 1), m), {});
  console.log(`\nwould set ${plan.length.toLocaleString()} logos from ${new Set(plan.map((p) => p.domain)).size.toLocaleString()} websites`);
  console.log(`  by ats: ${JSON.stringify(byAts)}`);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  fs.writeFileSync(OUT, 'id,ats,slug,domain,logo_url\n' + plan.map((p) => [p.id, p.ats, q(p.slug), p.domain, q(p.logo_url)].join(',')).join('\n') + '\n');
  console.log(`  plan written to ${OUT}`);

  if (!APPLY) { console.log('\nDRY RUN: nothing written. APPLY=1 to save.'); await local.end(); await prod.end(); return; }
  let saved = 0;
  for (let j = 0; j < plan.length; j += 2000) {
    const chunk = plan.slice(j, j + 2000);
    const r = await prod.query(
      `UPDATE companies c SET logo_url = v.logo_url, updated_at = NOW()
         FROM jsonb_to_recordset($1::jsonb) AS v(id bigint, logo_url text)
        WHERE c.id = v.id AND ${NEEDS_LOGO_SQL.replace(/logo_url/g, 'c.logo_url')}`,
      [JSON.stringify(chunk.map((p) => ({ id: p.id, logo_url: p.logo_url })))]);
    saved += r.rowCount;
  }
  console.log(`saved ${saved.toLocaleString()} logos.`);
  await local.end(); await prod.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
