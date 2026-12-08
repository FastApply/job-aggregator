// Harri adapter — employer profiles at https://harri.com/{slug} (hospitality: restaurants, hotels).
// slug = the profile slug as Harri spells it ("City-Winery-Chicago", "Man-BeB1uvjUvJQE", "hearthkitchen").
// A posting lives at https://harri.com/{brand slug}/job/{id}-{title slug}.
//
// harri.com is an AngularJS shell with nothing in its HTML; the page reads JSON from gateway.harri.com
// with no key, cookie or token. Read 2026-12-08 (City-Winery-Chicago, city-winery-international,
// Man-BeB1uvjUvJQE, HawksmoorChicago, hearthkitchen, Colibri-Mexican-Bistro-1, copper-vine):
//   GET  /core/api/v1/profile/slug/{slug}
//        -> {data: {id, type: "brand", career_portal_enabled, is_archived}, status_code: 200}
//        Unknown slug -> HTTP 400 {data: "Slug not found"}; a closed brand -> HTTP 400
//        {data: {code: "BRAND_NOT_REACHABLE"}}. The lookup ignores case (city-winery-chicago works).
//   POST /core/api/v1/harri_search/search_jobs
//        body {brand_level_ids: [id], size, start, source: "web", flow: "CAREER_PORTAL",
//              sort: ["publish_date"], sort_type: "desc"}   (the career-portal page's own body; it
//        asks 30 a time and 1000 from its multi-apply form, this asks 100)
//        -> {data: {hits, results: [{id, aliasPosition, position {name}, brand {id, name, slug,
//            external_business_name}, locations [{city, state (full name), country, country_code,
//            formatted_address}], publishTime (ISO), compensation {code: RANGE / SET_AMOUNT /
//            TO_BE_DISCUSSED, rate {code: PER_HOUR / PER_YEAR ...}, compensation_from, compensation_to}}]}}
//        A single location gives its own postings; a group or enterprise id gives every child
//        location's (City Winery International: 30 across 10 venues). No text in the list.
//   GET  /core-reader/api/v1/profile/job/{id}
//        -> {data: {job: {description (HTML), status: PUBLISHED / EXPIRED, publish_date (RFC 1123),
//            alias_position, Position {name, position_type {name}}, Timing [{code: FULL_TIME ...}],
//            JobLocation [{Location {formatted_address}, City {name}, State {code}, Country {code}}],
//            Compensation [{JobCompensation {compensation_from, compensation_to, Compensation [{code}],
//            CompensationRate [{code}]}}]}, brand {..., settings {currency {code}}}, top_parent_brand}}
//        Unknown id -> HTTP 422 JOB_NOT_FOUND. This is the only place the posting text is.
//   GET  /core-reader/api/v1/profile/brand/{id}
//        -> {data: {name, external_business_name, slug, type (child / enterprise / brand),
//            BrandMedia [{type: "profile_image", path, uuid, file_extension}], Jobs [...]}}; read here
//        for the name and logo only. The logo is https://media-cdn.harri.com/{path}{uuid}/240_240.jpeg.
// So a board costs 2 requests, one per 100 jobs, and one per job. A posting listed under a
// location's slug is the same id under its parent's slug, so the two boards overlap by design.
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const GATEWAY = 'https://gateway.harri.com';
const SITE = 'https://harri.com';
const MEDIA = 'https://media-cdn.harri.com/';
const PAGE_SIZE = 100;
const MAX_PAGES = 50; // 5,000 jobs
// Posting texts read per board; past that a job keeps its list row only (title, place, pay, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.HARRI_GAP_MS || 600);
// The shared queue makes a big board slow (400 postings at 600 ms = 4 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every profile is the same Harri gateway, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Harri's own pages at the top level of harri.com, never an employer profile.
const VENDOR_PATHS = new Set(['job', 'jobs', 'internal', 'login', 'signup', 'search', 'about-us', 'platform', 'privacy', 'terms',
  'cookie-policy', 'request-a-demo', 'partners', 'employee-records', 'uk', 'us', 'blog', 'resources', '404', 'api']);

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?harri\.com\/(?:internal\/)?([^/?#]+)/i);
  if (m) { try { s = decodeURIComponent(m[1]); } catch { s = m[1]; } }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(s) || VENDOR_PATHS.has(s.toLowerCase())) throw new Error(`Harri HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${SITE}/${slugOf(slug)}`;

// One gateway call. Returns {status, json}; json is null when the body is not JSON.
async function call(path, body) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(`${GATEWAY}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'user-agent': UA, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new Error(`Harri network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  }
}

// A status the adapter does not read as "gone". Worded without "HTTP 400" on purpose: Harri answers
// 400 for several passing faults and the crawler reads "HTTP 400" as permanent.
const passing = (what, status) => new Error(`Harri ${what} answered status ${status} (retry)`);

/** {id, archived} off a /profile/slug answer; throws the 404 wording for an unknown or closed profile. */
function parseSlugLookup(status, json) {
  const d = json && json.data;
  if (status === 400 && d === 'Slug not found') throw new Error('Harri HTTP 404 (not found): no such profile');
  if (status === 400 && d && d.code === 'BRAND_NOT_REACHABLE') throw new Error('Harri HTTP 404 (not found): profile is closed');
  if (status === 404) throw new Error('Harri HTTP 404 (not found)');
  if (status !== 200 || !d || typeof d !== 'object' || !Number.isInteger(d.id)) throw passing('profile lookup', status);
  if (d.is_archived === true) throw new Error('Harri HTTP 404 (not found): profile is archived');
  return { id: d.id, type: d.type || null, careerPortal: d.career_portal_enabled === true };
}

/** {hits, rows} off a search_jobs answer; throws (retry) when it is not one. */
function parseSearch(json) {
  const d = json && json.data;
  if (!d || typeof d !== 'object' || !Array.isArray(d.results)) throw new Error('Harri unexpected search answer (retry)');
  return { hits: Number.isFinite(Number(d.hits)) ? Number(d.hits) : d.results.length, rows: d.results.filter((r) => r && Number.isInteger(r.id)) };
}

const text = (s) => decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
// Harri's own "username" filter, which builds the title part of a posting link.
const urlize = (s) => String(s || '').toLowerCase().trim().replace(/[^a-zA-Z_0-9\-.]+/g, ' ').replace(/ /g, '-');

const INTERVAL = { PER_HOUR: 'hour', PER_DAY: 'day', PER_WEEK: 'week', PER_MONTH: 'month', PER_YEAR: 'year' };
const TIMING = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time' };
const CURRENCY = { US: 'USD', GB: 'GBP', CA: 'CAD', IE: 'EUR' };

const rowTitle = (row) => text(row.aliasPosition) || text(row.position && row.position.name);

/** "Chicago, IL, US" from a posting's detail locations, else "Atlanta, Georgia, US" from its list row. */
function jobLocation(row, job) {
  const fromDetail = (Array.isArray(job && job.JobLocation) ? job.JobLocation : []).map((l) => {
    const loc = (l && l.Location) || {};
    const city = (l.City || loc.city || {}).name;
    const state = (l.State || loc.state || {}).code;
    const country = (l.Country || loc.country || {}).code;
    return [city, state, country].map((x) => text(x)).filter(Boolean).join(', ') || text(loc.formatted_address);
  }).filter(Boolean);
  const fromRow = (Array.isArray(row && row.locations) ? row.locations : []).map((l) => (
    [l.city, l.state, l.country_code || l.country].map((x) => text(x)).filter(Boolean).join(', ') || text(l.formatted_address)
  )).filter(Boolean);
  const out = [...new Set(fromDetail.length ? fromDetail : fromRow)];
  return out.length ? out.join(' / ') : null;
}

// {min, max, interval} from the detail's Compensation, else the list row's compensation.
function pay(row, job) {
  const jc = job && Array.isArray(job.Compensation) && job.Compensation[0] && job.Compensation[0].JobCompensation;
  const rc = (row && row.compensation) || {};
  const from = jc ? jc.compensation_from : rc.compensation_from;
  const to = jc ? jc.compensation_to : rc.compensation_to;
  const rate = jc ? ((jc.CompensationRate || [])[0] || {}).code : (rc.rate || {}).code;
  const min = amount(from);
  const max = amount(to) || min; // SET_AMOUNT carries only compensation_from
  return { min, max, interval: min || max ? INTERVAL[rate] || null : null };
}

/**
 * A search row (and its profile/job detail, when it was read) as a job.
 * @param {object} row one result of search_jobs
 * @param {object|null} detail the `data` of profile/job/{id}: {job, brand, top_parent_brand}
 * @param {string} slug the board the crawl is for (used when the row names no brand slug)
 */
function toJob(row, detail, slug) {
  const job = (detail && detail.job) || null;
  const brand = (detail && detail.brand) || row.brand || {};
  const brandSlug = (row.brand && row.brand.slug) || brand.slug || slug;
  const title = rowTitle(row) || text(job && (job.alias_position || (job.Position && job.Position.name)));
  const { min, max, interval } = pay(row, job);
  const country = ((row.locations || [])[0] || {}).country_code || null;
  const currency = (brand.settings && brand.settings.currency && brand.settings.currency.code) || CURRENCY[country] || null;
  const timings = (job && Array.isArray(job.Timing) ? job.Timing : []).map((t) => TIMING[t.code] || text(t.name)).filter(Boolean);
  const published = row.publishTime || (job && job.publish_date) || null;
  const when = published ? new Date(published) : null;
  const description = job && typeof job.description === 'string' && text(job.description) ? job.description.trim() : null;
  return {
    external_id: `harri_${row.id}`,
    title,
    department: text(job && job.Position && job.Position.position_type && job.Position.position_type.name) || null,
    location: jobLocation(row, job),
    workplace_type: null,
    employment_type: timings.length ? [...new Set(timings)].join(', ') : null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? currency : null,
    salary_interval: interval,
    description,
    url: `${SITE}/${brandSlug}/job/${row.id}-${urlize(title)}`,
    posted_at: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null,
    raw_data: {
      id: row.id,
      slug,
      brand_id: brand.id || null,
      brand_slug: brandSlug,
      hiring_company: text(brand.external_business_name) || text(brand.name) || null,
      plus_tips: !!(row.compensation && row.compensation.plus_tips),
    },
  };
}

/** {companyName, logoUrl} off a profile/brand answer. */
function brandMeta(json) {
  const b = (json && json.data && typeof json.data === 'object' ? json.data : {});
  const m = (Array.isArray(b.BrandMedia) ? b.BrandMedia : []).find((x) => x && x.type === 'profile_image' && x.format !== 'VIDEO' && x.path && x.uuid);
  let logoUrl = null;
  if (m) logoUrl = /^https?:\/\//.test(m.path) ? m.path : `${MEDIA}${m.path}${m.uuid}/240_240.${m.file_extension || 'jpeg'}`;
  return { companyName: text(b.external_business_name) || text(b.name) || null, logoUrl };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const looked = await call(`/core/api/v1/profile/slug/${encodeURIComponent(slug)}`);
  const { id } = parseSlugLookup(looked.status, looked.json);

  const rows = [];
  const seen = new Set();
  let capped = false;
  for (let page = 0; ; page++) {
    const r = await call('/core/api/v1/harri_search/search_jobs', {
      brand_level_ids: [id], size: PAGE_SIZE, start: page * PAGE_SIZE, source: 'web', flow: 'CAREER_PORTAL', sort: ['publish_date'], sort_type: 'desc',
    });
    if (r.status !== 200) throw passing('job search', r.status);
    const { hits, rows: got } = parseSearch(r.json);
    const fresh = got.filter((x) => !seen.has(x.id));
    for (const x of fresh) { seen.add(x.id); rows.push(x); }
    if (!fresh.length || got.length < PAGE_SIZE || rows.length >= hits) break;
    if (page + 1 >= MAX_PAGES) { capped = true; break; }
  }

  // The name and logo are a nicety: a crawl does not fail for them.
  const meta = await call(`/core-reader/api/v1/profile/brand/${id}`).then((r) => (r.status === 200 ? brandMeta(r.json) : null)).catch(() => null);

  const jobs = [];
  for (let i = 0; i < rows.length; i++) {
    let detail = null;
    if (i < MAX_DETAILS) {
      const r = await call(`/core-reader/api/v1/profile/job/${rows[i].id}`).catch(() => null);
      if (r && r.status === 200 && r.json && r.json.data && r.json.data.job) detail = r.json.data;
    }
    jobs.push(toJob(rows[i], detail, slug));
  }
  return { jobs, meta: { companyName: meta ? meta.companyName : null, logoUrl: meta ? meta.logoUrl : null, capped } };
}

/**
 * Full text of one posting, for the description backfill: profile/job/{id} through the shared
 * queue. Returns the HTML, or 'SKIP' when the posting is gone (422 JOB_NOT_FOUND, deleted, no
 * longer published) or has no body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?harri\.com\/(?:internal\/)?[^/?#]+\/job\/(\d+)(?:[-/?#]|$)/i);
  if (!m) return 'SKIP';
  const r = await call(`/core-reader/api/v1/profile/job/${m[1]}`);
  if (r.status === 404 || r.status === 410 || r.status === 422) return 'SKIP';
  if (r.status !== 200) throw passing('posting', r.status);
  const job = r.json && r.json.data && r.json.data.job;
  if (!job) throw new Error('Harri unexpected posting answer (retry)');
  if (job.deleted === true || (job.status && job.status !== 'PUBLISHED')) return 'SKIP';
  const d = typeof job.description === 'string' ? job.description.trim() : '';
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseSlugLookup, parseSearch, jobLocation, brandMeta, urlize, fetchTimeoutMs };
