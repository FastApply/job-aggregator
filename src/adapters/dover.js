// Dover adapter — hosted careers pages at https://jobs.dover.com/{slug}. slug = the careers-page slug
// (lower case; the API reads "Lattica" and "lattica" alike and answers with the lower-case one).
// Postings live at https://jobs.dover.com/{slug}/{jobId}; the older app.dover.com/jobs/{slug} and
// app.dover.com/apply/{slug}/{jobId} links 301 there.
//
// The pages are a client-rendered shell with no job data in the HTML, so the app's own JSON API is
// the only source. No key, plain GETs, read 2026-12-08:
//   GET https://jobs.dover.com/api/v1/careers-page-slug/{slug}
//     -> {id (uuid), slug, name, logo, careers_page_info, primary_domain, ...}; unknown slug -> 404 {"detail":"Not found."}
//   GET https://jobs.dover.com/api/v1/careers-page/{id}/jobs?limit=100&offset=N
//     -> {count, next, previous, results:[{id (uuid), title, workplace_type (REMOTE/HYBRID/ONSITE),
//         locations:[{location_type (REMOTE/HYBRID/IN_OFFICE), name, is_primary, location_option{city,state,country}}],
//         is_published, is_sample}]}. 100 a page by default; `next` is the full URL of the next page
//         (xperteez: 535 jobs, six pages).
//   GET https://jobs.dover.com/api/v1/inbound/application-portal-job/{jobId}
//     -> the posting: user_provided_description (HTML), created, active, compensation{lower_bound,
//        upper_bound, currency_code, salary_range_type (YEARLY/HOURLY), employment_type (FULL_TIME ...),
//        open_to_sharing_comp}, client_name, client_logo. Unknown job -> 404.
//   GET https://jobs.dover.com/api/v1/jobs/{jobId}/get_job_description
//     -> {user_provided_description, user_facing_description, generated_description, use_dover_jd}; read
//        only when the portal answer has no text. (Its generated_description was another job's text on
//        Dover's own board, so it is never used.)
// So a board costs 1 + one per 100 jobs + one per job. Pay is published only when open_to_sharing_comp
// is true, as the page shows it.
// NOTE: jobs.dover.com/robots.txt says "Disallow: /api/". The public page itself calls these endpoints
// from the browser and they need no key, but a crawler reading them goes against that line.
// Employer list: https://jobs.dover.com/feed/careers_sitemap (2,933 boards on 2026-12-08).
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API = 'https://jobs.dover.com/api/v1';
const PAGE_SIZE = 100;
const MAX_PAGES = 30; // 3,000 jobs
// Postings read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.DOVER_GAP_MS || 600);
// The shared queue makes a big board slow (400 postings at 600 ms = 4 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Dover API, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Dover's own paths on jobs.dover.com / app.dover.com, never an employer board.
const RESERVED = new Set(['api', 'feed', 'static', 'jobs', 'apply', 'admin', 'cal', 'hooks', 'lever', 'mcp', 'oauth', 'utils', 'sitemap.xml', 'robots.txt', 'login', 'signup']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:jobs|app)\.dover\.com\/(?:(?:jobs|apply)\/)?([^/?#]+)/i);
  if (m) s = m[1];
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(s) || RESERVED.has(s)) throw new Error(`Dover HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `https://jobs.dover.com/${slug}`;

/** The job id of a posting URL (jobs.dover.com/{slug}/{id} or app.dover.com/apply/{slug}/{id}), or null. */
function jobIdOf(url) {
  const m = String(url || '').match(new RegExp(`^https?://(?:jobs|app)\\.dover\\.com/(?:apply/)?[^/?#]+/(${UUID})(?:[/?#]|$)`, 'i'));
  return m ? m[1].toLowerCase() : null;
}

// GET a JSON answer. Returns {status, data}; data is null unless the status is 200.
async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Dover network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    if (res.status !== 200) return { status: res.status, data: null };
    try {
      return { status: 200, data: await res.json() };
    } catch {
      throw new Error('Dover unexpected answer (retry)');
    }
  }
}

const WORKPLACE = { REMOTE: 'remote', HYBRID: 'hybrid', ONSITE: 'onsite', IN_OFFICE: 'onsite' };
const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACT: 'Contract', CONTRACTOR: 'Contract', INTERNSHIP: 'Internship', TEMPORARY: 'Temporary' };
const INTERVAL = { YEARLY: 'year', MONTHLY: 'month', WEEKLY: 'week', DAILY: 'day', HOURLY: 'hour' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** "New York, NY / Austin, TX" from a row's locations, the primary one first. */
function rowLocation(locations) {
  const list = (Array.isArray(locations) ? locations : []).filter((l) => l && typeof l.name === 'string' && l.name.trim());
  list.sort((a, b) => Number(Boolean(b.is_primary)) - Number(Boolean(a.is_primary)));
  const names = [...new Set(list.map((l) => l.name.trim()))];
  return names.length ? names.join(' / ') : null;
}

function workplaceOf(row) {
  const w = WORKPLACE[String(row.workplace_type || '').toUpperCase()];
  if (w) return w;
  const kinds = new Set((row.locations || []).map((l) => WORKPLACE[String(l && l.location_type).toUpperCase()]).filter(Boolean));
  return kinds.size === 1 ? [...kinds][0] : kinds.size > 1 ? 'hybrid' : null;
}

/**
 * A list row (and its posting, when it was read) as a job.
 * @param {object} row a result of /careers-page/{id}/jobs
 * @param {string} slug
 * @param {object|null} p the /inbound/application-portal-job/{id} answer
 * @param {string|null} extraHtml text from get_job_description, used when the posting has none
 */
function toJob(row, slug, p, extraHtml = null) {
  p = p || {};
  const c = p.compensation || {};
  const shown = c.open_to_sharing_comp === true;
  const min = shown ? amount(c.lower_bound) : null;
  const max = shown ? amount(c.upper_bound) : null;
  const src = { ...row, locations: (row.locations && row.locations.length ? row.locations : p.locations) || [], workplace_type: row.workplace_type || p.workplace_type };
  const description = (typeof p.user_provided_description === 'string' ? p.user_provided_description.trim() : '') || extraHtml || null;
  return {
    external_id: `dover_${row.id}`,
    title: String(p.title || row.title || '').trim(),
    department: null,
    location: rowLocation(src.locations) || (typeof p.location === 'string' && p.location.trim() ? p.location.trim() : null),
    workplace_type: workplaceOf(src),
    employment_type: c.employment_type ? EMPLOYMENT[String(c.employment_type).toUpperCase()] || String(c.employment_type) : null,
    salary_min: min || max,
    salary_max: max || min,
    salary_currency: min || max ? c.currency_code || null : null,
    salary_interval: min || max ? INTERVAL[String(c.salary_range_type || '').toUpperCase()] || null : null,
    description,
    url: `https://jobs.dover.com/${slug}/${row.id}`,
    posted_at: p.created || null,
    raw_data: { id: row.id, slug, client_id: p.client_id || null, visa_support: typeof p.visa_support === 'boolean' ? p.visa_support : null },
  };
}

/** The text of a get_job_description answer: what the employer wrote, else Dover's published version. */
function descriptionOf(d) {
  if (!d || typeof d !== 'object') return null;
  for (const k of ['user_provided_description', 'user_facing_description']) {
    if (typeof d[k] === 'string' && d[k].trim()) return d[k].trim();
  }
  return null;
}

// A job's posting, plus its text from get_job_description when the posting has none.
async function readPosting(id) {
  const r = await getJson(`${API}/inbound/application-portal-job/${id}`);
  if (r.status !== 200 || !r.data || typeof r.data !== 'object') return { status: r.status, posting: null, extra: null };
  let extra = null;
  if (!(typeof r.data.user_provided_description === 'string' && r.data.user_provided_description.trim())) {
    const d = await getJson(`${API}/jobs/${id}/get_job_description`).catch(() => null);
    if (d && d.status === 200) extra = descriptionOf(d.data);
  }
  return { status: 200, posting: r.data, extra };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const board = await getJson(`${API}/careers-page-slug/${encodeURIComponent(slug)}`);
  if (board.status === 404) throw new Error('Dover HTTP 404 (not found)');
  if (board.status !== 200) throw new Error(`Dover HTTP ${board.status} (retry)`);
  if (!board.data || typeof board.data.id !== 'string') throw new Error('Dover unexpected answer (retry)');
  const boardSlug = typeof board.data.slug === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(board.data.slug) ? board.data.slug : slug;

  const rows = [];
  const seen = new Set();
  let capped = false;
  let total = 0; // the list's own count
  let url = `${API}/careers-page/${board.data.id}/jobs?limit=${PAGE_SIZE}`;
  for (let page = 1; url; page++) {
    const r = await getJson(url);
    // The board was just found, so a 404 here is not a missing board: worded so it is not read as one.
    if (r.status !== 200) throw new Error(`Dover job list answered ${r.status} (retry)`);
    if (!r.data || !Array.isArray(r.data.results)) throw new Error('Dover unexpected answer (retry)');
    total = Number(r.data.count) || 0;
    let fresh = 0;
    for (const row of r.data.results) {
      if (!row || !row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      fresh++;
      if (row.is_published === false || row.is_sample === true) continue;
      rows.push(row);
    }
    const next = typeof r.data.next === 'string' && r.data.next.startsWith(`${API}/careers-page/`) ? r.data.next : null;
    if (!next || !fresh) break;
    if (page >= MAX_PAGES) { capped = true; break; }
    url = next;
  }

  if (total > seen.size) capped = true;
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'Dover');
    if (described.has(`dover_${rows[i].id}`)) { jobs.push({ external_id: `dover_${rows[i].id}`, seenOnly: true }); continue; }
    let got = null;
    if (read++ < MAX_DETAILS) got = await readPosting(rows[i].id).catch(() => null);
    jobs.push(toJob(rows[i], boardSlug, got && got.posting, got && got.extra));
  }
  return { jobs, meta: { companyName: board.data.name || null, logoUrl: board.data.logo || null, capped } };
}

/**
 * Full text of one posting, for the description backfill. Returns the HTML, or 'SKIP' when the
 * posting is gone (404), closed, or has no body. A passing fault throws, so it is tried again.
 */
async function fetchDescription(url) {
  const id = jobIdOf(url);
  if (!id) return 'SKIP';
  const r = await readPosting(id);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Dover HTTP ${r.status} (retry)`);
  if (r.posting.active === false) return 'SKIP';
  const d = (typeof r.posting.user_provided_description === 'string' ? r.posting.user_provided_description.trim() : '') || r.extra;
  return d && d.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, jobIdOf, rowLocation, descriptionOf, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
