'use strict';
/**
 * Phase 2.3: fetch boards' own ATS pages, read the employer logo and website off them
 * (src/enrich/board-page.js), check the logo, and store the result in board_page_facts
 * (migrations/0019). applyBoardPageFacts then writes employers (and an empty board logo).
 *
 * Logo checks at fetch time: an image content type, at least MIN_BYTES (MIN_SVG_BYTES for SVG),
 * not .ico. The bytes' sha1 is stored so the apply step can refuse an image many employers share
 * (a platform's default art: ats-logos.js found JazzHR's own wordmark on every JazzHR board).
 */
const crypto = require('crypto');
const { extract, SUPPORTED, isEmployerHost } = require('../enrich/board-page');
const { displayName, isWeakName, pageNameMatches, isPlaceholderName } = require('../utils/display-name');
const { careerCenterUrl, websiteFromCareerCenter, homeName, descriptionName } = require('../enrich/adp-employer');
const { measureLogo } = require('../enrich/logo-light');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const MIN_BYTES = 1500;
const MIN_SVG_BYTES = 300;
const MAX_BYTES = 5_000_000;

async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' }); } finally { clearTimeout(t); }
}

/** The image format from the first bytes, or null. ICO is reported so it can be refused. */
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 1024)).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

/**
 * Fetch and check a logo: { sha1, bytes, type } or { reject }. The format is read from the bytes:
 * Dayforce and Manatal serve real logos as application/octet-stream or with no type at all.
 */
async function checkLogo(url, { fetchImpl = fetchWithTimeout } = {}) {
  try {
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'image/*' } }, 15000);
    if (!res.ok) return { reject: `http ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    const type = sniff(buf);
    if (!type) return { reject: `not an image (${String(res.headers.get('content-type') || 'no type').split(';')[0]})` };
    if (type === 'image/x-icon') return { reject: 'ico' };
    if (buf.length > MAX_BYTES) return { reject: 'too big' };
    if (buf.length < (type === 'image/svg+xml' ? MIN_SVG_BYTES : MIN_BYTES)) return { reject: `too small (${buf.length} bytes)` };
    const m = measureLogo(buf, type);
    return { sha1: crypto.createHash('sha1').update(buf).digest('hex'), bytes: buf.length, type, light: m ? m.light : null };
  } catch (e) { return { reject: `fetch ${e.name === 'AbortError' ? 'timeout' : e.message}` }; }
}

/**
 * ADP Workforce Now (src/enrich/adp-employer.js): the website from the career page's own data,
 * then a name the website's home page states for that domain, else one the board's job
 * descriptions state and a domain they link to confirms. No logo (ADP serves it as data).
 */
async function adpFacts(board, row, { fetchImpl, q }) {
  const url = careerCenterUrl(board.ats_slug);
  row.page_url = url;
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json', 'accept-language': 'en-US' } }, 20000);
  row.http_status = res.status;
  if (!res.ok) { row.error = `http ${res.status}`; return row; }
  const site = websiteFromCareerCenter(await res.json().catch(() => null));
  if (site) {
    row.website = site; row.website_evidence = 'adp career center link';
    try {
      const home = await fetchImpl(`https://${site}/`, { headers: { 'user-agent': UA, accept: 'text/html' } }, 15000);
      if (home.ok) row.name = homeName((await home.text()).slice(0, 500000), site);
    } catch { /* the website is still known */ }
  }
  if (!row.name && q) {
    const { rows: jobs } = await q(`SELECT description FROM jobs WHERE company_id = $1 AND removed_at IS NULL
                                      AND description IS NOT NULL ORDER BY id DESC LIMIT 12`, [board.id]);
    const d = descriptionName(jobs, { website: site });
    if (d) {
      row.name = d.name;
      if (!row.website) { row.website = d.domain; row.website_evidence = 'named in job descriptions'; }
    }
  }
  return row;
}

/** One board: fetch the page, extract, check the logo. Returns a board_page_facts row. */
async function factsFor(board, { fetchImpl = fetchWithTimeout, q = null } = {}) {
  const row = { company_id: board.id, ats: board.ats, http_status: null, page_url: null, logo_url: null, logo_sha1: null,
    logo_bytes: null, logo_type: null, logo_reject: null, website: null, website_evidence: null, name: null, error: null };
  if (board.ats === 'adp_workforcenow') {
    try { return await adpFacts(board, row, { fetchImpl, q }); }
    catch (e) { row.error = e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 200); return row; }
  }
  try {
    const res = await fetchImpl(board.career_url, { headers: { 'user-agent': UA, accept: 'text/html' } }, 20000);
    row.http_status = res.status;
    row.page_url = res.url || board.career_url;
    if (!res.ok) { row.error = `http ${res.status}`; return row; }
    const html = (await res.text()).slice(0, 3_000_000);
    const x = extract(board.ats, html, { url: row.page_url, name: board.company_name });
    row.website = x.website; row.website_evidence = x.evidence; row.name = x.name;
    if (x.logo) {
      row.logo_url = x.logo;
      const c = await checkLogo(x.logo, { fetchImpl });
      if (c.reject) row.logo_reject = c.reject;
      else {
        row.logo_sha1 = c.sha1; row.logo_bytes = c.bytes; row.logo_type = c.type;
        // White on transparent: invisible on a white tile, so never applied (src/enrich/logo-light.js).
        if (c.light) row.logo_reject = 'light logo';
      }
    }
  } catch (e) { row.error = e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 200); }
  return row;
}

// SQL twin of isWeakName (src/utils/display-name.js), for picking boards to read.
const WEAK_NAME_SQL = `(coalesce(trim(e.name), '') = '' OR e.name ~* '[0-9a-f]{8}-?[0-9a-f]{4}' OR e.name ~ '^[a-z0-9]+([-_.][a-z0-9]+)*$'
  OR e.name ~* '^(careers|jobs?|karriere)[-_ ]')`;

// Main boards with jobs on a supported platform, whose employer lacks a logo, a website or a good name, not
// fetched in the last retryDays. Busiest first: the most user-visible gaps go first.
const BOARDS_SQL = `
  SELECT c.id, c.ats, c.career_url, c.company_name, c.ats_slug
    FROM companies c
    JOIN employers e ON e.id = c.employer_id
    LEFT JOIN board_page_facts f ON f.company_id = c.id
   WHERE c.canonical_id IS NULL AND c.status = 'active' AND coalesce(c.last_crawl_jobs, 0) > 0
     AND c.ats = ANY($1::text[]) AND c.career_url ~* '^https?://'
     AND (e.logo_url IS NULL OR e.domain IS NULL OR ${WEAK_NAME_SQL})
     AND (f.company_id IS NULL OR f.fetched_at < now() - ($2 || ' days')::interval)
   ORDER BY c.last_crawl_jobs DESC NULLS LAST, c.id
   LIMIT $3`;

const UPSERT_SQL = `
  INSERT INTO board_page_facts (company_id, ats, fetched_at, http_status, page_url, logo_url, logo_sha1, logo_bytes,
                                logo_type, logo_reject, website, website_evidence, error, name)
  SELECT * FROM unnest($1::int[], $2::text[], $3::timestamptz[], $4::int[], $5::text[], $6::text[], $7::text[], $8::int[],
                       $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[])
  ON CONFLICT (company_id) DO UPDATE SET ats = EXCLUDED.ats, fetched_at = EXCLUDED.fetched_at,
    http_status = EXCLUDED.http_status, page_url = EXCLUDED.page_url, logo_url = EXCLUDED.logo_url,
    logo_sha1 = EXCLUDED.logo_sha1, logo_bytes = EXCLUDED.logo_bytes, logo_type = EXCLUDED.logo_type,
    logo_reject = EXCLUDED.logo_reject, website = EXCLUDED.website, website_evidence = EXCLUDED.website_evidence,
    error = EXCLUDED.error, name = EXCLUDED.name`;

const COLS = ['company_id', 'ats', 'fetched_at', 'http_status', 'page_url', 'logo_url', 'logo_sha1', 'logo_bytes',
  'logo_type', 'logo_reject', 'website', 'website_evidence', 'error', 'name'];

/**
 * Fetch up to `limit` boards of `ats` (default: every supported platform) and store their facts.
 * conc pages at once; dry fetches and extracts but stores nothing.
 */
// A random sample per platform for the review page, read without board_page_facts (so it works
// before migration 0019 and writes nothing).
const SAMPLE_SQL = `
  SELECT id, ats, career_url, company_name, ats_slug FROM (
    SELECT c.id, c.ats, c.career_url, c.company_name, c.ats_slug,
           row_number() OVER (PARTITION BY c.ats ORDER BY random()) AS rn
      FROM companies c JOIN employers e ON e.id = c.employer_id
     WHERE c.canonical_id IS NULL AND c.status = 'active' AND coalesce(c.last_crawl_jobs, 0) > 0
       AND c.ats = ANY($1::text[]) AND c.career_url ~* '^https?://'
       AND (e.logo_url IS NULL OR e.domain IS NULL OR ${WEAK_NAME_SQL})) x
   WHERE rn <= $2`;

async function collectBoardPageFacts(q, { ats = SUPPORTED, limit = 500, conc = 8, retryDays = 30, dry = false,
  samplePerAts = 0, fetchImpl = fetchWithTimeout, log = () => {}, shouldStop = () => false } = {}) {
  const list = (Array.isArray(ats) ? ats : String(ats).split(',')).filter((a) => SUPPORTED.includes(a));
  const { rows: boards } = samplePerAts
    ? await q(SAMPLE_SQL, [list, samplePerAts])
    : await q(BOARDS_SQL, [list, String(retryDays), limit]);
  const out = [];
  const queue = [...boards];
  await Promise.all(Array.from({ length: Math.max(1, conc) }, async () => {
    while (queue.length && !shouldStop()) {
      const b = queue.shift();
      const r = await factsFor(b, { fetchImpl, q });
      r.fetched_at = new Date();
      out.push(r);
      if (out.length % 100 === 0) log(`${out.length}/${boards.length} boards read`);
    }
  }));
  if (!dry) {
    for (let i = 0; i < out.length; i += 1000) {
      const part = out.slice(i, i + 1000);
      await q(UPSERT_SQL, COLS.map((c) => part.map((r) => r[c] ?? null)));
    }
  }
  const totals = { boards: boards.length, read: out.length, ok: 0, logo: 0, logoOk: 0, website: 0, name: 0, perAts: {}, rejects: {} };
  for (const r of out) {
    const a = (totals.perAts[r.ats] = totals.perAts[r.ats] || { read: 0, ok: 0, logo: 0, website: 0, name: 0 });
    a.read++;
    if (r.http_status && r.http_status < 400) { totals.ok++; a.ok++; }
    if (r.logo_url) totals.logo++;
    if (r.logo_sha1) { totals.logoOk++; a.logo++; }
    if (r.logo_reject) totals.rejects[r.logo_reject.split(' (')[0]] = (totals.rejects[r.logo_reject.split(' (')[0]] || 0) + 1;
    if (r.website) { totals.website++; a.website++; }
    if (r.name) { totals.name++; a.name++; }
  }
  return { totals, rows: out };
}

// An image whose bytes more than this many employers share is checked against their names: a
// franchise brand logo is shared by its franchisees (State Farm agents 299, Jackson Hewitt 94,
// Servpro 75, Planet Fitness 32 on 2026-12-08), a platform default by unrelated employers.
const MAX_SHARE = 3;
// Share of those names that must agree on a name key for the image to count as their brand.
const BRAND_AGREE = 0.6;
const BRAND_NOISE = new Set(['the', 'and', 'inc', 'llc', 'ltd', 'corp', 'company', 'group', 'careers', 'career', 'jobs',
  'franchise', 'location', 'store', 'agency', 'agent', 'office', 'services', 'service', 'team']);

/** Name keys: its words of 4+ letters, its first word ("The NOW ...", "Blo ...", "PMI ..."), and
 *  the first 5 letters of the name run together (keyruscolombia / keyrusbrazil). */
function brandKeys(name) {
  const s = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’`]/g, '');
  const all = s.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const first = all.find((w) => w !== 'the');
  const words = all.filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !BRAND_NOISE.has(w));
  const compact = all.filter((w) => w !== 'the').join('');
  const keys = new Set(words.map((w) => `w:${w}`));
  if (first && first.length >= 2) keys.add(`f:${first}`);
  if (compact.length >= 5) keys.add(`p:${compact.slice(0, 5)}`);
  return keys;
}

/** Pure. names of the employers sharing one image -> true when most of them agree on a name key.
 *  Empty names never agree; fewer than two named employers is no evidence of a brand. */
function sharedByOneBrand(names) {
  const named = names.filter((n) => String(n || '').trim());
  if (named.length < 2) return false;
  const count = new Map();
  for (const n of named) for (const k of brandKeys(n)) count.set(k, (count.get(k) || 0) + 1);
  return Math.max(0, ...count.values()) / named.length >= BRAND_AGREE;
}

/**
 * Write stored facts: an employer without a logo takes the board's checked logo (unless it is light,
 * or shared by more than maxShare employers whose names do not agree on a brand), an employer whose
 * website is missing or only board-sourced (often a guessed <slug>.com) takes the page's website.
 * The board's own companies.logo_url is filled when empty, so search shows it now (that queues
 * the board for re-indexing; paced on the company outbox). An employer whose name is weak (empty,
 * an id, a slug) and still board-sourced takes the name the page states, when it matches the board
 * (Phase 2.4). Sources say 'board_page'.
 */
async function applyBoardPageFacts(q, { ats = SUPPORTED, apply = false, maxShare = MAX_SHARE, maxCompanyOutbox = 2000,
  chunk = 500, pollMs = 20000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const list = (Array.isArray(ats) ? ats : String(ats).split(',')).filter((a) => SUPPORTED.includes(a));
  const { rows } = await q(`
    WITH shared AS (
      SELECT f.logo_sha1, count(DISTINCT c.employer_id) AS employers
        FROM board_page_facts f JOIN companies c ON c.id = f.company_id
       WHERE f.logo_sha1 IS NOT NULL GROUP BY 1)
    SELECT f.company_id, f.ats, c.employer_id, c.company_name, f.logo_url, f.logo_sha1, f.logo_reject, s.employers AS logo_share, f.website,
           e.logo_url AS employer_logo, e.domain AS employer_domain, e.domain_source, c.logo_url AS board_logo,
           f.name AS page_name, e.name AS employer_name, e.name_source
      FROM board_page_facts f
      JOIN companies c ON c.id = f.company_id
      JOIN employers e ON e.id = c.employer_id
      LEFT JOIN shared s ON s.logo_sha1 = f.logo_sha1
     WHERE f.ats = ANY($1::text[])
     ORDER BY coalesce(c.last_crawl_jobs, 0) DESC, c.id`, [list]);
  const logos = [], sites = [], boardLogos = [], names = new Map();
  const totals = { facts: rows.length, logos: 0, sharedRefused: 0, lightRefused: 0, websites: 0, boardLogos: 0,
    names: 0, namesUnmatched: 0, namesPlaceholder: 0, written: {} };
  const seenEmployerLogo = new Set();
  // Images shared by more than maxShare employers: a brand logo when their names agree.
  const namesBySha = new Map();
  for (const r of rows) if (r.logo_sha1 && Number(r.logo_share) > maxShare) {
    if (!namesBySha.has(r.logo_sha1)) namesBySha.set(r.logo_sha1, new Map());
    namesBySha.get(r.logo_sha1).set(r.employer_id, r.company_name);
  }
  const brand = new Map([...namesBySha].map(([sha, m]) => [sha, sharedByOneBrand([...m.values()])]));
  for (const r of rows) {
    if (r.logo_sha1) {
      const refused = r.logo_reject ? 'lightRefused'
        : Number(r.logo_share) > maxShare && !brand.get(r.logo_sha1) ? 'sharedRefused' : null;
      if (!r.employer_logo) {
        if (refused) totals[refused]++;
        else if (!seenEmployerLogo.has(r.employer_id)) { logos.push({ id: r.employer_id, logo: r.logo_url }); seenEmployerLogo.add(r.employer_id); }
      }
      // A board's own page logo fills its empty logo whether or not the employer already has one,
      // so a rerun (after the employer write landed, or a stopped pacing loop) still finishes the boards.
      if (!refused && !r.board_logo) boardLogos.push({ id: r.company_id, logo: r.logo_url });
    }
    if (r.website && isEmployerHost(r.website) && (!r.employer_domain || r.domain_source === 'board') && r.website !== r.employer_domain) {
      sites.push({ id: r.employer_id, site: r.website });
    }
    // Busiest board first: its page names the employer.
    if (r.page_name && !names.has(r.employer_id) && (r.name_source == null || r.name_source === 'board')
        && isWeakName(r.employer_name)) {
      // displayName is null for a placeholder ('DO NOT USE', 'Default') and for no name at all.
      const dn = displayName(r.page_name);
      if (!dn) { if (isPlaceholderName(r.page_name) || /\bdo\s*n[o']?t\s+use\b/i.test(r.page_name)) totals.namesPlaceholder++; }
      else if (pageNameMatches(r.page_name, r.company_name)) names.set(r.employer_id, r.page_name);
      else totals.namesUnmatched++;
    }
  }
  totals.names = names.size;
  totals.logos = logos.length; totals.websites = new Set(sites.map((s) => s.id)).size; totals.boardLogos = boardLogos.length;
  if (!apply) return totals;

  const w1 = await q(`UPDATE employers e SET logo_url = v.l, logo_source = 'board_page', updated_at = now()
                        FROM unnest($1::int[], $2::text[]) AS v(id, l) WHERE e.id = v.id AND e.logo_url IS NULL`,
    [logos.map((x) => x.id), logos.map((x) => x.logo)]);
  totals.written.employerLogos = w1.rowCount;
  const bySite = new Map(sites.map((s) => [s.id, s.site]));
  const w2 = await q(`UPDATE employers e SET domain = v.d, domain_source = 'board_page', updated_at = now()
                        FROM unnest($1::int[], $2::text[]) AS v(id, d)
                       WHERE e.id = v.id AND (e.domain IS NULL OR e.domain_source = 'board')`,
    [[...bySite.keys()], [...bySite.values()]]);
  totals.written.employerWebsites = w2.rowCount;
  const w3 = await q(`UPDATE employers e SET name = v.n, display_name = v.dn, name_source = 'board_page', updated_at = now()
                        FROM unnest($1::int[], $2::text[], $3::text[]) AS v(id, n, dn)
                       WHERE e.id = v.id AND (e.name_source IS NULL OR e.name_source = 'board')`,
    [[...names.keys()], [...names.values()], [...names.values()].map(displayName)]);
  totals.written.employerNames = w3.rowCount;
  totals.written.boardLogos = 0;
  for (let i = 0; i < boardLogos.length; i += chunk) {
    for (;;) {
      const { rows: [o] } = await q('SELECT count(*)::int AS n FROM companies WHERE index_dirty_at IS NOT NULL');
      if (o.n < maxCompanyOutbox) break;
      log(`company outbox at ${o.n} (limit ${maxCompanyOutbox}), waiting`);
      await sleep(pollMs);
    }
    const part = boardLogos.slice(i, i + chunk);
    const w = await q(`UPDATE companies c SET logo_url = v.l FROM unnest($1::int[], $2::text[]) AS v(id, l)
                        WHERE c.id = v.id AND c.logo_url IS NULL`, [part.map((x) => x.id), part.map((x) => x.logo)]);
    totals.written.boardLogos += w.rowCount;
  }
  return totals;
}

/**
 * Clear employer websites that are not an employer's: a sign-in host, a utility link or a job
 * platform (isEmployerHost), set from a board's career URL (domain_source 'board') or its page
 * ('board_page') before those hosts were refused. Other sources are left alone.
 */
async function retractNonEmployerDomains(q, { apply = false } = {}) {
  const { rows } = await q(`SELECT id, domain, domain_source FROM employers
                             WHERE domain IS NOT NULL AND domain_source IN ('board', 'board_page')`);
  const bad = rows.filter((r) => !isEmployerHost(r.domain));
  const hosts = new Map();
  for (const r of bad) hosts.set(r.domain, (hosts.get(r.domain) || 0) + 1);
  const totals = { checked: rows.length, retract: bad.length, top: [...hosts].sort((a, b) => b[1] - a[1]).slice(0, 15) };
  if (apply && bad.length) {
    const w = await q(`UPDATE employers SET domain = NULL, domain_source = NULL, updated_at = now()
                        WHERE id = ANY($1::int[]) AND domain_source IN ('board', 'board_page')`, [bad.map((r) => r.id)]);
    totals.retracted = w.rowCount;
  }
  return totals;
}

/**
 * Re-check stored logos that were collected before the light-logo measure existed: fetch each
 * accepted logo again and mark the white-on-transparent ones 'light logo' (so apply skips them).
 */
async function measureStoredLogos(q, { ats = SUPPORTED, conc = 8, fetchImpl = fetchWithTimeout, log = () => {} } = {}) {
  const list = (Array.isArray(ats) ? ats : String(ats).split(',')).filter((a) => SUPPORTED.includes(a));
  const { rows } = await q(`SELECT company_id, logo_url FROM board_page_facts
                             WHERE logo_sha1 IS NOT NULL AND logo_reject IS NULL AND ats = ANY($1::text[])`, [list]);
  const light = [];
  let done = 0, unknown = 0;
  const queue = [...rows];
  await Promise.all(Array.from({ length: Math.max(1, conc) }, async () => {
    while (queue.length) {
      const r = queue.shift();
      const c = await checkLogo(r.logo_url, { fetchImpl });
      if (c.light) light.push(r.company_id);
      else if (c.light == null) unknown++;
      if (++done % 500 === 0) log(`${done}/${rows.length} logos measured, ${light.length} light`);
    }
  }));
  if (light.length) {
    await q(`UPDATE board_page_facts SET logo_reject = 'light logo' WHERE company_id = ANY($1::int[]) AND logo_reject IS NULL`, [light]);
  }
  return { measured: rows.length, light: light.length, unknown };
}

module.exports = { collectBoardPageFacts, applyBoardPageFacts, retractNonEmployerDomains, measureStoredLogos, factsFor, checkLogo, sniff, sharedByOneBrand, MAX_SHARE };
