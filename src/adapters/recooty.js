// Recooty adapter — hosted job boards at https://jobs.recooty.com/{company}. slug = the company path.
//
// Read 2026-12-08 in an ordinary browser:
//   GET /{company}?page=N                -> HTML, 10 postings a page. Each is
//       <h3 ...><a ... href="https://jobs.recooty.com/{company}/{title-slug}-{code}">Title</a></h3>
//       followed by a <ul> of three <li>: place ("[REMOTE]" or a town), "Full Time", "Entry Level".
//       A <ul class="pagination"> links ?page=2..N. Page title "{Company} - Latest Jobs".
//   GET /{company}/{title-slug}-{code}   -> HTML with a JobPosting JSON-LD (description as HTML).
//
// TWO THINGS TO KNOW BEFORE RUNNING IT
// 1. jobs.recooty.com answers a plain server request with a Cloudflare challenge (403 "Just a
//    moment..."). This adapter does nothing about that: it uses global fetch and reports the challenge
//    as a retry error. To crawl Recooty, route the host through the existing Web Unlocker
//    (src/utils/brightdata-proxy.js): BRIGHTDATA_PROXY=1 and BD_ROUTE_HOSTS=...,jobs.recooty.com.
//    Web Unlocker bills per request, and a board costs one request per 10 jobs plus one per job.
// 2. The site rate-limits hard: a second page inside about a minute answered 429 "Too Many Requests"
//    even in a browser. The default gap is therefore 20 s (RECOOTY_GAP_MS); through the unlocker a
//    shorter gap may hold, which was not measured.
// Not verified live from a server: an unknown company's answer (assumed 404), and paging past the last
// page (the walk stops on a page with no new postings).
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const BASE = 'https://jobs.recooty.com';
const MAX_PAGES = 100; // 1,000 jobs
const MAX_DETAILS = 200;
const MIN_GAP_MS = Number(process.env.RECOOTY_GAP_MS || 20000);
const fetchTimeoutMs = 3 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Recooty's own paths under jobs.recooty.com, never a company.
const RESERVED = new Set(['jobfeed', 'images', 'css', 'js', 'assets', 'widget', 'api', 'cdn-cgi', 'search']);

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?jobs\.recooty\.com\/([^/?#]+)/i);
  if (m) s = m[1];
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(s) || RESERVED.has(s)) throw new Error(`Recooty HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${BASE}/${slug}`;
const isChallenge = (html) => /<title>\s*Just a moment/i.test(html) || /cf-chl-|_cf_chl_opt/.test(html);
const isRateLimited = (html) => /<title>\s*Too Many Requests/i.test(html);

async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, signal: AbortSignal.timeout(60000) });
    } catch (e) {
      throw new Error(`Recooty network error (retry): ${e.message}`);
    }
    const html = await res.text().catch(() => '');
    if (isChallenge(html)) throw new Error('Recooty answered a Cloudflare challenge; route jobs.recooty.com through the Web Unlocker (retry)');
    if (res.status === 429 || isRateLimited(html) || res.status >= 500) {
      if (attempt < 3) { await sleep(60000 * attempt); continue; }
      throw new Error(`Recooty rate limited or failing, status ${res.status} (retry)`);
    }
    return { status: res.status, html };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The postings of one board page: [{path, title, place, type, level}], in page order. */
function parseListPage(html, slug) {
  const rows = [];
  const seen = new Set();
  const re = new RegExp(`<a\\b[^>]*href="(?:https?://jobs\\.recooty\\.com)?/${slug}/([a-z0-9][a-z0-9_-]*)"[^>]*>([\\s\\S]*?)</a>`, 'gi');
  const hits = [...html.matchAll(re)];
  for (let i = 0; i < hits.length; i++) {
    const path = hits[i][1];
    const title = text(hits[i][2]);
    if (seen.has(path) || !title) continue;
    seen.add(path);
    const end = i + 1 < hits.length ? hits[i + 1].index : html.length;
    const chunk = html.slice(hits[i].index, Math.min(end, hits[i].index + 3000));
    const items = [...chunk.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1])).filter(Boolean);
    rows.push({ path, title, place: items[0] || null, type: items[1] || null, level: items[2] || null });
  }
  return rows;
}

const isBoardPage = (html) => /Latest Jobs\s*<\/title>/i.test(html) || /class="pagination"/.test(html);

function boardMeta(html) {
  const t = text((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]).replace(/\s*-\s*Latest Jobs$/i, '');
  return { companyName: t || null, logoUrl: null };
}

/** The JobPosting JSON-LD of a posting page, or null. */
function parsePosting(html) {
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    // Recooty prints the description with raw line breaks, which JSON does not allow inside a string.
    try { d = JSON.parse(m[1]); } catch { try { d = JSON.parse(m[1].replace(/[\r\n\t]+/g, ' ')); } catch { continue; } }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
}

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship' };
const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

function postingLocation(p) {
  const places = (Array.isArray(p.jobLocation) ? p.jobLocation : [p.jobLocation]).filter(Boolean);
  const out = [...new Set(places.map((pl) => {
    const a = pl.address || {};
    const country = a.addressCountry && (a.addressCountry.name || a.addressCountry);
    return [a.addressLocality, a.addressRegion, country].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join(', ');
  }).filter(Boolean))];
  return out.length ? out.join(' / ') : null;
}

/**
 * @param {{path: string, title: string, place: string|null, type: string|null, level: string|null}} row
 * @param {object|null} p the posting's JobPosting JSON-LD, when it was read
 */
function toJob(row, slug, p) {
  p = p || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const remoteRow = /\bremote\b/i.test(row.place || '');
  const place = row.place && !/^\[?remote\]?$/i.test(row.place) ? row.place : null;
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean);
  // "{title-slug}-{code}": the code (gu285) is the company's own counter, so the company is part of the key.
  const code = (row.path.match(/-([a-z]{1,4}\d+)$/i) || [])[1] || row.path;
  return {
    external_id: `recooty_${slug}_${code.toLowerCase()}`,
    title: text(p.title) || row.title,
    department: null,
    location: postingLocation(p) || place,
    workplace_type: remoteRow || /TELECOMMUTE/i.test(String(p.jobLocationType || '')) ? 'remote' : null,
    employment_type: types.length ? types.map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : row.type || null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (p.baseSalary && p.baseSalary.currency) || null : null,
    salary_interval: min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : null,
    description: p.description ? decodeEntities(p.description).trim() || null : null,
    url: `${BASE}/${slug}/${row.path}`,
    posted_at: p.datePosted || null,
    raw_data: { slug, path: row.path, level: row.level || null },
  };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let meta = null;
  let capped = false;
  for (let page = 1; ; page++) {
    const r = await getPage(`${careerUrl(slug)}?page=${page}`);
    if (r.status === 404) throw new Error('Recooty HTTP 404 (not found)');
    if (r.status !== 200 || !isBoardPage(r.html)) throw new Error(`Recooty unexpected page, status ${r.status} (retry)`);
    if (!meta) meta = boardMeta(r.html);
    const got = parseListPage(r.html, slug).filter((x) => !seen.has(x.path));
    for (const x of got) { seen.add(x.path); rows.push(x); }
    if (!got.length || !new RegExp(`[?&]page=${page + 1}\\b`).test(r.html)) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }
  const jobs = [];
  for (let i = 0; i < rows.length; i++) {
    let posting = null;
    if (i < MAX_DETAILS) {
      const r = await getPage(`${BASE}/${slug}/${rows[i].path}`).catch(() => null);
      if (r && r.status === 200) posting = parsePosting(r.html);
    }
    jobs.push(toJob(rows[i], slug, posting));
  }
  return { jobs, meta: { companyName: meta.companyName, logoUrl: null, capped } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has no body. */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https?:\/\/jobs\.recooty\.com\/([a-z0-9_-]+)\/([a-z0-9_-]+)(?:[/?#]|$)/i);
  if (!m || RESERVED.has(m[1].toLowerCase())) return 'SKIP';
  const r = await getPage(`${BASE}/${m[1]}/${m[2]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Recooty unexpected page, status ${r.status} (retry)`);
  const p = parsePosting(r.html);
  const d = p && p.description ? decodeEntities(p.description).trim() : '';
  return text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseListPage, parsePosting, boardMeta, isBoardPage, isChallenge, fetchTimeoutMs };
