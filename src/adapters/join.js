// JOIN adapter — company pages at https://join.com/companies/{slug}. slug = the company "domain"
// (lower case; /companies/Roger 301s to /companies/roger). Postings live at
// https://join.com/companies/{slug}/{number}-{title-slug}.
//
// No open JSON API was found (/api/public/companies/{id}/jobs is 404; the app's GraphQL endpoint was
// not tried). The pages are server-rendered and carry their data as JSON, read 2026-12-08:
//   GET /companies/{slug}?page=N -> HTML with <script type="application/json" id="island-page-data">
//       {pageData:{company{id,name,domain,logoId,preference{isSpontaneousApplicationEnabled}},
//        mediaItems.items[logoId].versions[{type:'m',url}],
//        jobs:{items:[{id, idParam ("17004619-account-executive..."), title, createdAt, workplaceType
//        (ONSITE/HYBRID/REMOTE), remoteType (ANYWHERE/COUNTRY/null), city{cityName,countryName},
//        country{iso3166}, employmentType{name}, category{name}}],
//        pagination:{page, pageCount, perPage: 5, total}}}}.
//       FIVE jobs a page and no page-size parameter works (pageSize, perPage, limit were ignored), so a
//       board is walked with ?page=1..pageCount. `total` counts the "Spontaneous application" card as
//       one more when the company has it on, and that card takes a slot on the last page, so total
//       and page lengths are not checked against each other. A page past the last answers the last.
//       (On 2026-12-07 the same data was seen in __NEXT_DATA__ at props.pageProps.pageData; both are read.)
//   GET /companies/{slug}/{idParam} -> HTML with the same island, pageData.job{id, lastId, status
//       (ONLINE), description (HTML), employmentType{googleType}, salaryAmountFrom/To {amount (in
//       cents), currency}, salaryFrequency (PER_YEAR/PER_MONTH/...), workplaceType, city, category}
//       and a JobPosting JSON-LD with the same description.
// The number in a posting URL is NOT stable: it is the job's `lastId`, which changes when JOIN
// refreshes the posting (a list read minutes earlier already 301ed to a new number), and old
// numbers 301 to the current URL. The stable key is pageData `id`, so external_id = join_{id}.
// Unknown company or posting -> HTTP 404 "Page not found (404) | JOIN".
// So a board costs one request per 5 jobs plus one per job.
// Employer list: https://join.com/companies/sitemap.xml (5,711 companies; plain GET works). The jobs
// sitemap index (/companies/sitemap-jobs-index.xml) answered 403 from Cloudflare and is not used.
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const BASE = 'https://join.com';
const MAX_PAGES = 200; // 1,000 jobs
// Posting pages read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.JOIN_GAP_MS || 600);
// The shared queue makes a big board slow, so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same join.com app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Paths under /companies/ that are not a company.
const RESERVED = new Set(['sitemap.xml', 'sitemap-jobs-index.xml', 'search', 'login', 'signup']);

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?join\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?companies\/([^/?#]+)/i);
  if (m) s = m[1];
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(s) || RESERVED.has(s)) throw new Error(`JOIN HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${BASE}/companies/${slug}`;

// GET a page. A redirect that stays on join.com/companies/ is followed (a posting's number moves);
// any other is handed back. Returns {status, html, location}.
async function getPage(url) {
  let hops = 0;
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`JOIN network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const location = res.headers.get('location') || null;
    if (res.status >= 300 && res.status < 400 && location && hops < 2) {
      let to = null;
      try { to = new URL(location, url); } catch { /* bad location */ }
      if (to && to.hostname === 'join.com' && to.pathname.startsWith('/companies/')) { url = to.href; hops++; attempt = 0; continue; }
    }
    const html = res.status === 200 ? await res.text() : '';
    return { status: res.status, html, location };
  }
}

/** The pageData object of a company or posting page, or null. */
function parsePageData(html) {
  const island = String(html || '').match(/<script[^>]*id="island-page-data"[^>]*>([\s\S]*?)<\/script>/);
  if (island) {
    try { const d = JSON.parse(island[1]); if (d && d.pageData && typeof d.pageData === 'object') return d.pageData; } catch { /* not JSON */ }
  }
  const next = String(html || '').match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (next) {
    try { const d = JSON.parse(next[1]); const pd = d && d.props && d.props.pageProps && d.props.pageProps.pageData; if (pd && typeof pd === 'object') return pd; } catch { /* not JSON */ }
  }
  return null;
}

/** One company page: {rows, page, pageCount, company} or null when it is not a company page. */
function parseCompanyPage(html) {
  const pd = parsePageData(html);
  if (!pd || !pd.jobs || !Array.isArray(pd.jobs.items) || !pd.company) return null;
  const pg = pd.jobs.pagination || {};
  return {
    rows: pd.jobs.items.filter((x) => x && x.id && x.idParam && x.title),
    page: Number(pg.page) || 1,
    pageCount: Number(pg.pageCount) || 0,
    company: pd.company,
    logoUrl: logoOf(pd),
  };
}

function logoOf(pd) {
  const id = pd.company && pd.company.logoId;
  const item = id && pd.mediaItems && pd.mediaItems.items && pd.mediaItems.items[id];
  const versions = (item && Array.isArray(item.versions) ? item.versions : []).filter((v) => v && typeof v.url === 'string');
  const v = versions.find((x) => x.type === 'm') || versions.find((x) => x.type === 'l') || versions[0];
  if (!v) return null;
  return v.url.startsWith('//') ? `https:${v.url}` : v.url;
}

/** The posting of a job page: pageData.job, or null. */
function parseJobPage(html) {
  const pd = parsePageData(html);
  return pd && pd.job && typeof pd.job === 'object' && pd.job.id ? pd.job : null;
}

/** The JobPosting JSON-LD of a posting page, or null. */
function parsePosting(html) {
  for (const m of String(html || '').matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
}

const WORKPLACE = { REMOTE: 'remote', HYBRID: 'hybrid', ONSITE: 'onsite' };
const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', VOLUNTEER: 'Volunteer', PER_DIEM: 'Per diem', OTHER: null };
const INTERVAL = { PER_YEAR: 'year', PER_MONTH: 'month', PER_WEEK: 'week', PER_DAY: 'day', PER_HOUR: 'hour' };
// JOIN keeps pay in the currency's minor unit: {amount: 11000000, currency: 'EUR'} is EUR 110,000.
const money = (v) => (v && Number.isFinite(Number(v.amount)) && Number(v.amount) > 0 ? Number(v.amount) / 100 : null);

function placeOf(x) {
  const c = (x && x.city) || {};
  const parts = [c.cityName, c.countryName].filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
  return parts.length ? parts.join(', ') : null;
}

/**
 * A list row (and its posting, when it was read) as a job. The row comes from the company page in
 * English; the posting page is in the posting's own language, so the row's place and category win.
 * @param {object} row an item of pageData.jobs.items
 * @param {string} slug
 * @param {object|null} p pageData.job of the posting page
 * @param {object|null} ld the posting page's JobPosting JSON-LD, used for text when p has none
 */
function toJob(row, slug, p, ld = null) {
  p = p || {};
  const min = money(p.salaryAmountFrom);
  const max = money(p.salaryAmountTo);
  const currency = (p.salaryAmountFrom && p.salaryAmountFrom.currency) || (p.salaryAmountTo && p.salaryAmountTo.currency) || null;
  const google = p.employmentType && p.employmentType.googleType ? String(p.employmentType.googleType).toUpperCase() : null;
  const named = (row.employmentType && row.employmentType.name) || (p.employmentType && p.employmentType.name) || null;
  const idParam = p.idParam || row.idParam;
  const description = (typeof p.description === 'string' ? p.description.trim() : '') || (ld && typeof ld.description === 'string' ? ld.description.trim() : '') || null;
  return {
    external_id: `join_${row.id}`,
    title: String(row.title || p.title || '').trim(),
    department: (row.category && row.category.name) || (p.category && p.category.name) || null,
    location: placeOf(row) || placeOf(p),
    workplace_type: WORKPLACE[String(row.workplaceType || p.workplaceType || '').toUpperCase()] || null,
    employment_type: google && google in EMPLOYMENT ? EMPLOYMENT[google] || named : named,
    salary_min: min || max,
    salary_max: max || min,
    salary_currency: min || max ? currency : null,
    salary_interval: min || max ? INTERVAL[String(p.salaryFrequency || '').toUpperCase()] || null : null,
    description,
    url: `${BASE}/companies/${slug}/${idParam}`,
    posted_at: row.createdAt || p.createdAt || null,
    raw_data: {
      id: row.id,
      slug,
      last_id: p.lastId || Number(String(idParam).split('-')[0]) || null,
      remote_type: row.remoteType || p.remoteType || null,
      country: (row.country && row.country.iso3166) || (p.country && p.country.iso3166) || null,
    },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let first = null;
  let capped = false;
  for (let page = 1; ; page++) {
    stopIfAborted(opts, 'JOIN');
    const r = await getPage(`${careerUrl(slug)}${page > 1 ? `?page=${page}` : ''}`);
    if (r.status === 404 || r.status === 410) {
      // The company was just read, so a later page gone is a passing fault: worded so it is not read as a missing board.
      if (page > 1) throw new Error(`JOIN page ${page} answered ${r.status} (retry)`);
      throw new Error('JOIN HTTP 404 (not found)');
    }
    if (r.status !== 200) throw new Error(`JOIN HTTP ${r.status} (retry)`);
    const got = parseCompanyPage(r.html);
    if (!got) throw new Error('JOIN unexpected page (retry)');
    if (!first) first = got;
    // A page past the last answers the last one again.
    if (got.page !== page) { capped = page <= first.pageCount; break; }
    for (const row of got.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    if (page >= got.pageCount) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }

  // A posting already stored with text is only marked seen. That also keeps its stored URL: the number
  // in a JOIN URL moves, and rewriting it would make one job look like a new one to FastApply.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'JOIN');
    const key = `join_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    let ld = null;
    if (read++ < MAX_DETAILS) {
      const r = await getPage(`${careerUrl(slug)}/${rows[i].idParam}`).catch(() => null);
      if (r && r.status === 200) {
        posting = parseJobPage(r.html);
        // A moved number must still land on the same job.
        if (posting && posting.id !== rows[i].id) posting = null;
        else if (!posting || !posting.description) ld = parsePosting(r.html);
      }
    }
    jobs.push(toJob(rows[i], slug, posting, ld));
  }
  return { jobs, meta: { companyName: first.company.name || null, logoUrl: first.logoUrl, capped } };
}

/**
 * Full text of one posting, for the description backfill. Returns the HTML, or 'SKIP' when the
 * posting is gone (404/410), no longer online, or has no body. A passing fault throws.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?join\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?companies\/([a-z0-9][a-z0-9_-]*)\/(\d+[^/?#]*)/i);
  if (!m) return 'SKIP';
  const r = await getPage(`${BASE}/companies/${m[1].toLowerCase()}/${m[2]}`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`JOIN HTTP ${r.status} (retry)`);
  const p = parseJobPage(r.html);
  if (p && p.status && p.status !== 'ONLINE') return 'SKIP';
  const ld = parsePosting(r.html);
  if (!p && !ld) throw new Error('JOIN unexpected page (retry)');
  const d = (p && typeof p.description === 'string' ? p.description.trim() : '') || (ld && typeof ld.description === 'string' ? ld.description.trim() : '');
  return d && d.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parsePageData, parseCompanyPage, parseJobPage, parsePosting, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
