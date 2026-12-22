// Manatal adapter — career pages at www.careers-page.com/{slug}. slug = the employer's page slug.
//
// The page's own JSON API, no key or session:
//   GET /api/v1.0/c/{slug}/          -> {name, logo, is_job_listing_enabled, ...}
//   GET /api/v1.0/c/{slug}/jobs/?page=N -> {count, next, results[]}, 20 a page whatever page_size asks,
//       each with the full HTML description, city/state/country and location_display; salary_min/max and
//       currency_code only where is_salary_visible; organization_name on agency boards (the client hired for).
// Unknown slug -> 404 "No ClientPortalSettings matches". Many boards are recruiting agencies; a few post
// one role in hundreds of towns. Closed job = gone from the list. Checked 2026-10-23.
// Rate limit: an AWS WAF rule answers 429 (then 403) to one IP sending ~8 requests a second, so every
// request in the process shares one queue, MIN_GAP_MS apart, and a 429/403 waits and retries.
//
// Subdomain boards, {slug}.careers-page.com (checked 2026-12-21). Some boards live only there: the API
// above answers 404 for them (19 of 148 slugs in a list checked 2026-12-21), so fetchJobs falls back
// to the server-rendered pages:
//   GET /?page=N      -> list HTML. Every template has a.job-title-link with data-job-id (a UUID),
//                        data-job-title and, mostly, data-job-city / data-job-country. Page size varies
//                        by board (5, 10, 20, 30); past the last page the server answers 200 with no jobs.
//   GET /jobs/{uuid}  -> the posting. Most templates carry a JobPosting JSON-LD (description HTML,
//                        datePosted, employmentType, jobLocation, hiringOrganization {name, sameAs, logo});
//                        the rest only div.job-post-description, and the company in "<title>Job | Company".
// Unknown subdomain -> 404. These pages sit behind Cloudflare, which answers a bot challenge (429,
// cf-mitigated: challenge) to about 1 request in 13 at any pace (2026-12-21). The reader does not try
// to get past it: it backs off BLOCKED_WAIT_MS and carries on, on a queue of its own (subQueue) so the
// back-offs never hold up the API boards.
// A crawl reads the list pages only; the description backfill fetches each posting page once
// (fetchDescription), as on CareerPlug. Reading posting pages in the crawl (it read the first 50 per
// board until 2026-12-22) ran big boards past fetchTimeoutMs: every subdomain board in the process
// shares subQueue, each challenge holds it 90s, and the backfill's later fetch was needed anyway for
// the rest. What the crawl no longer gets from a posting page: datePosted (lists are newest first, so
// these are the newest postings and first_seen_at stands in), employment type and salary (the
// enrichment lane reads them from the text), and the company name (set when the board is added).
// The logo is on the list page. MANATAL_SUB_MAX_DETAILS=N reads the first N posting pages again.
const BASE = 'https://www.careers-page.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const MAX_PAGES = 250; // 5,000 jobs
const MIN_GAP_MS = Number(process.env.MANATAL_GAP_MS || 1000);
const BLOCKED_WAIT_MS = 90 * 1000;
// The shared queue makes a big board slow (5,000 jobs = 250 pages), so the crawler gets a longer limit.
// 60 minutes: lingonova's subdomain list (4,291 jobs, ~215 pages) took 2,861s on 2026-12-22, 29
// Cloudflare holds of 90s included.
const fetchTimeoutMs = 60 * 60 * 1000;
const SUB_MAX_DETAILS = Number(process.env.MANATAL_SUB_MAX_DETAILS || 0);
const { decodeEntities } = require('./html-entities');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: concurrent boards take turns, MIN_GAP_MS apart.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Subdomain pages: their own queue, so a Cloudflare back-off waits only for them.
const subQueue = { nextAt: 0 };
let blockedHolds = 0; // challenges that held the subdomain queue, for the crawl's meta
async function subTurn() {
  const now = Date.now();
  const at = Math.max(now, subQueue.nextAt);
  subQueue.nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

function slugOf(slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(s)) throw new Error(`Manatal HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Manatal network error (retry): ${e.message}`);
    }
    if (res.status === 404) throw new Error('Manatal HTTP 404 (not found)');
    if ((res.status === 429 || res.status === 403) && attempt < 4) {
      nextAt = Math.max(nextAt, Date.now() + BLOCKED_WAIT_MS); // hold the whole queue, not just this board
      continue;
    }
    if (!res.ok) throw new Error(`Manatal HTTP ${res.status} (retry)`);
    return res.json();
  }
}

/** A subdomain HTML page through subQueue: {status, html}. A 429/403 challenge backs off and retries. */
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await subTurn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Manatal network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status === 403) && attempt < 4) {
      blockedHolds++;
      subQueue.nextAt = Math.max(subQueue.nextAt, Date.now() + BLOCKED_WAIT_MS);
      continue;
    }
    return { status: res.status, html: res.status === 200 ? await res.text() : '' };
  }
}

const subBase = (slug) => `https://${slug}.careers-page.com`;
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() || null : null;
};

/** Job rows of a subdomain list page: [{id, title, location}], in page order, one per posting. */
function parseSubList(html) {
  const out = [];
  const seen = new Set();
  for (const m of String(html || '').matchAll(/<a\b[^>]*class="[^"]*\bjob-title-link\b[^"]*"[^>]*>/g)) {
    const tag = m[0];
    const id = attr(tag, 'data-job-id');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    const where = [attr(tag, 'data-job-city'), attr(tag, 'data-job-country')].filter(Boolean);
    out.push({ id: id.toLowerCase(), title: attr(tag, 'data-job-title'), location: where.length ? where.join(', ') : null });
  }
  return out;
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

// The <div ...> element that starts at i, through its matching </div>.
function divAt(html, i) {
  const re = /<div\b|<\/div>/g;
  re.lastIndex = i;
  let depth = 0;
  for (let m; (m = re.exec(html));) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(i, re.lastIndex);
  }
  return null;
}

/** Posting text from a page without JSON-LD: the inner HTML of div.job-post-description. */
function pageDescription(html) {
  const c = String(html || '').search(/<div\b[^>]*class="[^"]*\bjob-post-description\b/);
  if (c < 0) return null;
  const div = divAt(html, c);
  if (!div) return null;
  const inner = div.slice(div.indexOf('>') + 1, -'</div>'.length).trim();
  return inner || null;
}

/** The board's logo off a list page: <img ... alt="Company Logo" class="logo"/> (both templates). */
function listLogo(html) {
  for (const m of String(html || '').matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\salt="Company Logo"/i.test(tag) && !/\sclass="[^"]*\blogo\b[^"]*"/i.test(tag)) continue;
    const src = attr(tag, 'src');
    if (src && /^https:\/\//.test(src)) return src;
  }
  return null;
}

/** "Risk Operations Associate | Mamo" -> "Mamo". */
function pageCompany(html) {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(String(html || ''));
  const parts = m ? decodeEntities(m[1]).split('|') : [];
  return parts.length > 1 ? parts[parts.length - 1].trim() || null : null;
}

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', SEASONAL: 'Seasonal', PER_DIEM: 'Per diem', VOLUNTEER: 'Volunteer' };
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
 * A subdomain list row (plus its posting page, when read) as a job.
 * @param {{id: string, title: string|null, location: string|null}} row
 * @param {object|null} p the JobPosting JSON-LD
 * @param {string|null} pageHtml the posting text off the page, used when there is no JSON-LD text
 */
function toSubJob(row, slug, p, pageHtml = null) {
  p = p || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean);
  const title = (typeof p.title === 'string' && decodeEntities(p.title).trim()) || row.title || '';
  const location = postingLocation(p) || row.location || null;
  const org = p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? p.hiringOrganization.name.trim() : null;
  const remote = /TELECOMMUTE/i.test(String(p.jobLocationType || '')) || /\bremote\b/i.test(`${title} ${location || ''}`);
  return {
    external_id: `manatal_${row.id}`,
    title,
    department: null,
    location,
    workplace_type: remote ? 'remote' : null,
    employment_type: types.length ? types.map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (p.baseSalary && p.baseSalary.currency) || null : null,
    salary_interval: min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : null,
    description: (p.description ? decodeEntities(p.description).trim() : '') || pageHtml || null,
    url: `${subBase(slug)}/jobs/${row.id}`,
    posted_at: p.datePosted || null,
    raw_data: { id: row.id, slug, subdomain: true, hiring_company: org },
  };
}

async function fetchSubdomainJobs(slug) {
  const base = subBase(slug);
  const holdsAtStart = blockedHolds;
  const rows = [];
  const seen = new Set();
  let capped = false;
  let listLogoUrl = null;
  for (let page = 1; ; page++) {
    const r = await getPage(`${base}/?page=${page}`);
    if (r.status === 404 && page === 1) throw new Error('Manatal HTTP 404 (not found)');
    if (r.status !== 200) throw new Error(`Manatal HTTP ${r.status} (retry)`);
    if (page === 1) listLogoUrl = listLogo(r.html);
    const got = parseSubList(r.html).filter((x) => !seen.has(x.id));
    for (const x of got) { seen.add(x.id); rows.push(x); }
    if (!got.length) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }
  const jobs = [];
  let companyName = null;
  let logoUrl = listLogoUrl;
  for (let i = 0; i < rows.length; i++) {
    let p = null;
    let pageHtml = null;
    if (i < SUB_MAX_DETAILS) {
      const r = await getPage(`${base}/jobs/${rows[i].id}`);
      if (r.status === 200) {
        p = parsePosting(r.html);
        if (!p || !p.description) pageHtml = pageDescription(r.html);
        const org = p && p.hiringOrganization;
        if (!companyName) companyName = (org && typeof org.name === 'string' && org.name.trim()) || pageCompany(r.html);
        if (!logoUrl && org && typeof org.logo === 'string' && /^https:\/\//.test(org.logo)) logoUrl = org.logo;
      } else if (r.status !== 404 && r.status !== 410 && !(r.status >= 300 && r.status < 400)) {
        throw new Error(`Manatal HTTP ${r.status} (retry)`);
      }
    }
    const job = toSubJob(rows[i], slug, p, pageHtml);
    if (job.title) jobs.push(job);
  }
  return { jobs, meta: { companyName, logoUrl, capped, subdomain: true, blockedHolds: blockedHolds - holdsAtStart } };
}

/**
 * Full text of one subdomain posting, for the description backfill. API-board rows already carry
 * their text from the list, so only {slug}.careers-page.com/jobs/{uuid} URLs are fetched. Returns the
 * HTML, or 'SKIP' when the posting is gone or has no body; a passing fault throws (retried next cycle).
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9][a-z0-9_-]*)\.careers-page\.com\/jobs\/([0-9a-f-]{36})(?:[/?#]|$)/i);
  if (!m || m[1].toLowerCase() === 'www') return 'SKIP';
  const r = await getPage(`${subBase(m[1].toLowerCase())}/jobs/${m[2].toLowerCase()}`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Manatal HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  const d = (p && p.description ? decodeEntities(p.description).trim() : '') || pageDescription(r.html);
  return d && d.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? d : 'SKIP';
}

function locationOf(j) {
  if (j.location_display && j.location_display.trim()) return j.location_display.trim();
  const parts = [j.city, j.state, j.country].map((x) => String(x || '').trim()).filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

function toJob(j, slug) {
  const salary = !!j.is_salary_visible;
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Number(v));
  return {
    external_id: `manatal_${j.id}`,
    title: String(j.position_name || '').trim(),
    department: null,
    location: locationOf(j),
    workplace_type: /\bremote\b/i.test(`${j.position_name} ${j.location_display || ''}`) ? 'remote' : null,
    employment_type: null,
    salary_min: salary ? num(j.salary_min) : null,
    salary_max: salary ? num(j.salary_max) : null,
    salary_currency: salary && (num(j.salary_min) || num(j.salary_max)) ? j.currency_code || null : null,
    salary_interval: null,
    description: j.description || null,
    url: `${BASE}/${slug}/job/${j.hash}`,
    posted_at: null,
    raw_data: { id: j.id, hash: j.hash, slug, hiring_company: j.organization_name || null, pinned: !!j.is_pinned_in_career_page },
  };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  let company;
  try {
    company = await getJson(`${BASE}/api/v1.0/c/${slug}/`);
  } catch (e) {
    // Not an API board: it may be a subdomain-only board (404 there too when it is neither).
    if (/HTTP 404/.test(e.message)) return fetchSubdomainJobs(slug);
    throw e;
  }
  const rows = [];
  let capped = false;
  if (company.is_job_listing_enabled !== false) {
    for (let page = 1; ; page++) {
      const d = await getJson(`${BASE}/api/v1.0/c/${slug}/jobs/?page=${page}`);
      rows.push(...(d.results || []));
      if (!d.next || !(d.results || []).length) break;
      if (page >= MAX_PAGES) { capped = true; break; }
    }
  }
  const seen = new Set();
  const jobs = [];
  for (const r of rows) {
    if (!r.id || !r.hash || seen.has(r.id)) continue;
    seen.add(r.id);
    jobs.push(toJob(r, slug));
  }
  return { jobs, meta: { companyName: (company.name || '').trim() || null, logoUrl: company.logo || null, capped } };
}

module.exports = { fetchJobs, fetchDescription, fetchSubdomainJobs, toJob, toSubJob, parseSubList, listLogo, parsePosting, pageDescription, pageCompany, locationOf, slugOf, fetchTimeoutMs };
