// Hireology adapter — every employer board is a path on one host: https://careers.hireology.com/{slug}.
// slug = that path segment, lowercase ("hilbishford"; /HilbishFord is 404). Postings live at
// /{orgSlug}/{jobId}/description (/{orgSlug}/{jobId} 301s there).
//
// The board is a server-rendered Next.js page; its flight payload holds the same markup and no
// extra data, and no JSON listing endpoint was found, so the markup is read. Read 2026-12-08:
//   GET /{slug}?page=N -> 10 cards a page, <li data-qa-id="job-card"> with
//       <a data-qa-id="job-card-title" href=".../{orgSlug}/{jobId}/description?ref=...">, job-card-org,
//       job-card-location (a street address, a "City, ST" or "Remote"), job-card-type ("Full Time")
//       and sometimes job-card-pay ("$15 – $17 an hour"). "<output>163 jobs found</output>", and a
//       <nav data-qa-id="pagination"> whose next link is data-qa-id="pagination-next". No page-size
//       parameter is honoured. A page past the last is 404.
//       A group board (sylvanlearning, 163 jobs) lists its member organisations' jobs, each linked
//       under the member's own slug (sylvanlearning-raleighnc/72504); the same job id also opens
//       under the group slug and is 404 under an unrelated one, so job ids are read as global.
//   GET /{orgSlug}/{jobId}/description -> a JobPosting JSON-LD: title, description (plain HTML, not
//       entity-escaped), datePosted, employmentType, hiringOrganization {name, logo, sameAs},
//       jobLocation address, jobLocationType TELECOMMUTE on remote roles, baseSalary
//       {currency, value {minValue, maxValue, unitText}} when pay is posted.
// So a board costs one request per 10 jobs plus one per job. Unknown slug -> 404 "Page Not Found".
//
// NOT READ: some organisations still serve Hireology's older career site at the same URL (seen on
// /toyota and /test): a page with no jobs in it, <div id="careers-index-container"> filled in the
// browser from api.hireology.com with a token printed in the page. That is thrown as "(retry)"
// rather than read as an empty board.
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const HOST = 'https://careers.hireology.com';
const MAX_PAGES = 150; // 1,500 jobs
// Posting pages read per board; past that a job keeps its card only (title, location, pay, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.HIREOLOGY_GAP_MS || 600);
// The shared queue makes a big board slow (40 list pages and 400 postings at 600 ms = 4.5 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Hireology host, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Paths of the careers host that are not boards.
const RESERVED = new Set(['api', '_next', 'images', 'stylesheets', 'assets', 'favicon.ico', 'robots.txt', 'sitemap_index.xml', 'sitemap.xml']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?careers\.hireology\.com\/([^/?#]+)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(s) || RESERVED.has(s)) throw new Error(`Hireology HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const boardUrl = (slug) => `${HOST}/${slug}`;
const careerUrl = (slug) => boardUrl(slugOf(slug));

// GET a page, without following redirects. Returns {status, html}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Hireology network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    return { status: res.status, html: res.status === 200 ? await res.text() : '' };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<svg[\s\S]*?<\/svg>/g, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const field = (card, name) => text((card.match(new RegExp(`data-qa-id="job-card-${name}"[^>]*>([\\s\\S]*?)</span>`)) || [])[1]) || null;

/** The job cards of one board page: [{id, org, title, company, location, type, pay}], in page order. */
function parseListPage(html) {
  const rows = [];
  const seen = new Set();
  const cards = html.split('data-qa-id="job-card"').slice(1);
  for (const raw of cards) {
    const card = raw.slice(0, raw.indexOf('</li>') >= 0 ? raw.indexOf('</li>') : raw.length);
    const a = card.match(/<a\b[^>]*href="(?:https:\/\/careers\.hireology\.com)?\/([^/"?#]+)\/(\d+)(?:\/description)?(?:\?[^"]*)?"[^>]*>([\s\S]*?)<\/a>/);
    if (!a || seen.has(a[2])) continue;
    seen.add(a[2]);
    rows.push({ id: a[2], org: a[1], title: text(a[3]), company: field(card, 'org'), location: field(card, 'location'), type: field(card, 'type'), pay: field(card, 'pay') });
  }
  return rows;
}

const hasNextPage = (html) => /<a\b[^>]*data-qa-id="pagination-next"/.test(html);
const isListPage = (html) => /data-qa-id="jobs-results"/.test(html) || /data-qa-id="filter-form"/.test(html);
// Hireology's older, browser-filled career site: no jobs in the page.
const isLegacyPage = (html) => /id="careers-index-container"/.test(html);
/** "163 jobs found" -> 163, or null. */
const totalCount = (html) => { const m = html.match(/>\s*([\d,]+) jobs? found\s*</); return m ? Number(m[1].replace(/,/g, '')) : null; };

function boardMeta(html) {
  const title = text((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/^Jobs for\s*/i, '');
  const logo = (html.match(/<meta property="og:image" content="(https:\/\/careers\.hireology\.com\/api\/branding-logo\/[^"]+)"/) || [])[1];
  return { companyName: title || null, logoUrl: logo || null };
}

/** The JobPosting JSON-LD of a posting page, or null. */
function parsePosting(html) {
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
}

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', SEASONAL: 'Seasonal', PER_DIEM: 'Per diem', VOLUNTEER: 'Volunteer' };
const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** A card's pay line, "$15 – $17 an hour", "$48,000 – $70,000 a year" or "C$18 – C$19 an hour" -> {min, max, currency, interval}. */
function parsePay(s) {
  const t = text(s);
  const nums = [...t.matchAll(/\$\s*([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replace(/,/g, ''))).filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return { min: null, max: null, currency: null, interval: null };
  const unit = (t.match(/\ban?\s+(hour|day|week|month|year)\b/i) || [])[1];
  return { min: Math.min(...nums.slice(0, 2)), max: Math.max(...nums.slice(0, 2)), currency: /\bCA?\$/.test(t) ? 'CAD' : 'USD', interval: unit ? unit.toLowerCase() : null };
}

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
 * A board card (and its posting's JSON-LD, when it was read) as a job.
 * @param {{id: string, org: string, title: string, company: string|null, location: string|null, type: string|null, pay: string|null}} row
 * @param {object|null} p the JobPosting JSON-LD
 */
function toJob(row, slug, p) {
  p = p || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const card = parsePay(row.pay);
  const min = amount(v.minValue) || amount(v.value) || card.min;
  const max = amount(v.maxValue) || amount(v.value) || card.max;
  const fromLd = Boolean(amount(v.minValue) || amount(v.maxValue) || amount(v.value));
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean);
  const remote = /TELECOMMUTE/i.test(String(p.jobLocationType || '')) || /^remote\b/i.test(row.location || '');
  const org = p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? p.hiringOrganization.name.trim() : null;
  return {
    external_id: `hireology_${row.id}`,
    title: text(p.title) || row.title,
    department: null,
    location: postingLocation(p) || row.location || null,
    workplace_type: remote ? 'remote' : null,
    employment_type: types.length ? types.map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : row.type || null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (fromLd ? (p.baseSalary && p.baseSalary.currency) || null : card.currency) : null,
    salary_interval: min || max ? (fromLd ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : card.interval) : null,
    description: (typeof p.description === 'string' && p.description.trim()) || null,
    url: `${HOST}/${row.org || slug}/${row.id}/description`,
    posted_at: p.datePosted || null,
    raw_data: { id: row.id, slug, org_slug: row.org || slug, hiring_company: org || row.company || null, address: row.location || null },
  };
}

async function getListPage(slug, page) {
  const r = await getPage(page > 1 ? `${boardUrl(slug)}?page=${page}` : boardUrl(slug));
  if (r.status === 200) return r.html;
  // Page 1 missing = no such board. A later page missing = the board shrank while it was read.
  if (r.status === 404 && page === 1) throw new Error('Hireology HTTP 404 (not found)');
  if (r.status === 404) return null;
  throw new Error(`Hireology HTTP ${r.status} (retry)`);
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let meta = null;
  let capped = false;
  for (let page = 1; ; page++) {
    const html = await getListPage(slug, page);
    if (html === null) break;
    if (isLegacyPage(html)) throw new Error('Hireology legacy career site, not readable (retry)');
    if (!isListPage(html)) throw new Error('Hireology unexpected page (retry)');
    if (!meta) meta = boardMeta(html);
    const got = parseListPage(html).filter((r) => !seen.has(r.id));
    // A page that says it has jobs but shows no card was not understood.
    if (page === 1 && !got.length && (totalCount(html) > 0 || /data-qa-id="job-card"/.test(html))) throw new Error('Hireology unexpected page (retry)');
    for (const r of got) { seen.add(r.id); rows.push(r); }
    if (!got.length || !hasNextPage(html)) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }
  const jobs = [];
  for (let i = 0; i < rows.length; i++) {
    let posting = null;
    if (i < MAX_DETAILS) {
      const r = await getPage(`${HOST}/${rows[i].org}/${rows[i].id}/description`).catch(() => null);
      if (r && r.status === 200) posting = parsePosting(r.html);
    }
    jobs.push(toJob(rows[i], slug, posting));
  }
  return { jobs, meta: { companyName: meta.companyName, logoUrl: meta.logoUrl, capped } };
}

/**
 * Full text of one posting, for the description backfill. Returns the HTML, or 'SKIP' when the
 * posting is gone (404, 410, or a redirect off it) or has no body. A passing fault throws, so
 * the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/careers\.hireology\.com\/([^/?#]+)\/(\d+)(?:[/?#]|$)/);
  if (!m || RESERVED.has(m[1].toLowerCase())) return 'SKIP';
  const r = await getPage(`${HOST}/${m[1]}/${m[2]}/description`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Hireology HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  const d = p && typeof p.description === 'string' ? p.description.trim() : '';
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseListPage, parsePosting, parsePay, boardMeta, hasNextPage, isListPage, isLegacyPage, totalCount, fetchTimeoutMs };
