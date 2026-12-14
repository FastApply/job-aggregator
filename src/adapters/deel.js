// Deel adapter — Deel ATS job boards at https://jobs.deel.com/{slug}. slug = the board's urlSlug, kept
// exactly as written: it is case-sensitive both ways (/Klarna and /gli are "Job Board Not Found", klarna
// and GLI are boards) and may hold a dot (zema.global). The older
// /job-boards/{slug} form 308s to /{slug}. Postings live at
// https://jobs.deel.com/{slug}/job-details/{uuid}/overview (without /overview it 308s there).
//
// No open listing API was found (/api/ is disallowed in robots.txt and is not used). The pages are
// server-rendered Next.js (app router) and carry their data in the React flight payload
// (self.__next_f.push([1,"..."]) scripts), read 2026-12-08:
//   GET /{slug} -> HTML. One flight row holds {careerPageSettings{urlSlug, preferredOrganizationName,
//       lightModeLogoUrl}, jobPostings:[...], orgSlug}; EVERY posting of the board is in it (Klarna: 85,
//       the same 85 ids as its sitemap), each as
//       {id (uuid, the one in the URL), jobId, title, richtextDescription ("$3b": a reference to a
//        text row "3b:T<hex byte length>,<html>"), isCompensationVisible, createdAt, updatedAt,
//        job{workArrangementEnum (REMOTE/HYBRID/ON_SITE/absent), jobEmploymentTypes[].employmentType.name,
//            jobLocations[].location{name, country{code,name}}, currentCompensation{currencyIsoCode,
//            minAmount, maxAmount, periodSlug (annually/monthly/hourly)}, jobTeams[].team.name,
//            jobDepartments[].department.name ("Department" / "Org Department" are unset defaults)},
//        jobPostingPublications[].currentState{stateSlug, createdAt}}.
//       The page also has an Organization and an ItemList JSON-LD. Unknown board -> HTTP 200 with
//       <title>Job Board Not Found</title>.
//   GET /{slug}/sitemap.xml -> the board URL and every posting URL; unknown board -> 404.
//   GET /{slug}/job-details/{uuid}/overview -> HTML whose flight payload has the same object under
//       "jobPosting", and a JobPosting JSON-LD (plain-text description, baseSalary when pay is shown).
//       Unknown posting -> HTTP 200 with <title>Job Not Found</title>.
// So a board costs ONE request. The exception: an employer that fronts the board with its own site
// (jobs.deel.com/deel 301s to www.deel.com/careers) — then the sitemap lists the postings (221 for
// Deel) and each posting page is read: 1 + one per job, capped at MAX_DETAILS.
// Pay is published only when isCompensationVisible is true, as the page shows it.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const BASE = 'https://jobs.deel.com';
// Posting pages read on the sitemap path. There is no list row to fall back on there, so postings
// past the cap are missing and the crawl is marked capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.DEEL_GAP_MS || 600);
// Only the sitemap path is slow (400 postings at 600 ms = 4 min); it gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same jobs.deel.com app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Deel's own paths on jobs.deel.com, never a board.
const RESERVED = new Set(['api', '_next', 'job-boards', 'job-details', 'static', 'sitemap.xml', 'robots.txt', 'favicon.ico']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?jobs\.deel\.com\/(?:job-boards\/)?([^/?#]+)/i);
  if (m) s = m[1];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s) || RESERVED.has(s.toLowerCase())) throw new Error(`Deel HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${BASE}/${slug}`;
const jobUrl = (slug, id) => `${BASE}/${slug}/job-details/${id}/overview`;

// GET a page, without following redirects. Returns {status, body, location}.
async function getPage(url, accept = 'text/html') {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Deel network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, body, location: res.headers.get('location') || null };
  }
}

const pageTitle = (html) => ((String(html || '').match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').trim();
const isBoardNotFound = (html) => /^Job Board Not Found$/i.test(pageTitle(html));
const isJobNotFound = (html) => /^Job Not Found$/i.test(pageTitle(html));

/**
 * The rows of a page's React flight payload: Map(row id -> text). A row is "id:json\n", or a text
 * row "id:T<hex length>,<that many UTF-8 bytes>" (how long strings such as descriptions are sent).
 */
function flightRows(html) {
  let s = '';
  for (const m of String(html || '').matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { s += JSON.parse(m[1]); } catch { /* not a string chunk */ }
  }
  const buf = Buffer.from(s, 'utf8');
  const rows = new Map();
  let i = 0;
  while (i < buf.length) {
    const colon = buf.indexOf(0x3a, i);
    if (colon < 0) break;
    const id = buf.toString('utf8', i, colon);
    if (buf[colon + 1] === 0x54) { // "T": a length-prefixed text row
      const comma = buf.indexOf(0x2c, colon);
      const len = comma < 0 ? NaN : parseInt(buf.toString('utf8', colon + 2, comma), 16);
      if (!Number.isFinite(len)) break;
      rows.set(id, buf.toString('utf8', comma + 1, comma + 1 + len));
      i = comma + 1 + len;
    } else {
      let nl = buf.indexOf(0x0a, colon);
      if (nl < 0) nl = buf.length;
      rows.set(id, buf.toString('utf8', colon + 1, nl));
      i = nl + 1;
    }
  }
  return rows;
}

// The first object in the flight rows for which pick(obj) is true.
function findObject(rows, marker, pick) {
  for (const [, v] of rows) {
    if (!v.includes(marker)) continue;
    let root;
    try { root = JSON.parse(v); } catch { continue; }
    const stack = [root];
    while (stack.length) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (!Array.isArray(o) && pick(o)) return o;
      for (const x of Array.isArray(o) ? o : Object.values(o)) if (x && typeof x === 'object') stack.push(x);
    }
  }
  return null;
}

// A flight string: "$3b" points at a row, "$$..." is a literal that starts with "$".
function resolve(rows, v) {
  if (typeof v !== 'string') return null;
  if (/^\$[0-9a-f]+$/.test(v)) return rows.has(v.slice(1)) ? rows.get(v.slice(1)) : null;
  return v.startsWith('$$') ? v.slice(1) : v;
}

// A posting with its description reference resolved to the HTML.
const withText = (rows, p) => ({ ...p, title: resolve(rows, p.title) || '', richtextDescription: resolve(rows, p.richtextDescription) });

/** A board page: {settings, postings} with every posting's description resolved, or null. */
function parseBoardPage(html) {
  const rows = flightRows(html);
  const o = findObject(rows, '"jobPostings":[', (x) => Array.isArray(x.jobPostings) && x.careerPageSettings && typeof x.careerPageSettings === 'object');
  if (!o) return null;
  return { settings: o.careerPageSettings, postings: o.jobPostings.filter((p) => p && p.id && p.title).map((p) => withText(rows, p)) };
}

/** The posting of a job page (flight payload), description resolved, or null. */
function parseJobPage(html) {
  const rows = flightRows(html);
  const o = findObject(rows, '"jobPosting":{', (x) => x.jobPosting && typeof x.jobPosting === 'object' && x.jobPosting.id && x.jobPosting.job);
  return o ? withText(rows, o.jobPosting) : null;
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

/** The posting ids of a board sitemap, in file order. */
function parseSitemap(xml) {
  const ids = [];
  const seen = new Set();
  for (const m of String(xml || '').matchAll(new RegExp(`<loc>\\s*https://jobs\\.deel\\.com/[^/<\\s]+/job-details/(${UUID})`, 'g'))) {
    if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
  }
  return ids;
}

const WORKPLACE = { REMOTE: 'remote', HYBRID: 'hybrid', ON_SITE: 'onsite', ONSITE: 'onsite' };
const INTERVAL = { annually: 'year', yearly: 'year', monthly: 'month', weekly: 'week', daily: 'day', hourly: 'hour' };
const LD_INTERVAL = { YEAR: 'year', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour' };
const LD_EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const names = (list, key) => [...new Set((Array.isArray(list) ? list : []).map((x) => x && x[key] && x[key].name).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))];

// "London, United Kingdom"; a name that already says where ("Remote - US", "Sweden") stands alone.
function placeOf(loc) {
  const name = loc && typeof loc.name === 'string' ? loc.name.trim() : '';
  const country = loc && loc.country && typeof loc.country.name === 'string' ? loc.country.name.trim() : '';
  if (!name) return country || null;
  if (!country || /^remote\b/i.test(name) || name.toLowerCase().includes(country.toLowerCase())) return name;
  return `${name}, ${country}`;
}

/**
 * A posting (from the board page or a job page flight payload) as a job.
 * @param {object} p the posting, richtextDescription already resolved to HTML
 */
function toJob(p, slug) {
  const j = p.job || {};
  const places = [...new Set((j.jobLocations || []).map((l) => placeOf(l && l.location)).filter(Boolean))];
  const c = p.isCompensationVisible === true && j.currentCompensation ? j.currentCompensation : {};
  const min = amount(c.minAmount);
  const max = amount(c.maxAmount);
  const departments = names(j.jobDepartments, 'department').filter((d) => !/^(org )?department$/i.test(d));
  const teams = names(j.jobTeams, 'team');
  const types = names(j.jobEmploymentTypes, 'employmentType');
  const published = (p.jobPostingPublications || []).map((x) => x && x.currentState && x.currentState.createdAt).filter(Boolean).sort()[0];
  const allRemote = places.length > 0 && places.every((s) => /^remote\b/i.test(s));
  return {
    external_id: `deel_${p.id}`,
    title: String(p.title || '').trim(),
    department: departments[0] || teams[0] || null,
    location: places.length ? places.join(' / ') : null,
    workplace_type: WORKPLACE[String(j.workArrangementEnum || '').toUpperCase()] || (allRemote ? 'remote' : null),
    employment_type: types.length ? types.join(', ') : null,
    salary_min: min || max,
    salary_max: max || min,
    salary_currency: min || max ? c.currencyIsoCode || null : null,
    salary_interval: min || max ? INTERVAL[String(c.periodSlug || '').toLowerCase()] || null : null,
    description: (typeof p.richtextDescription === 'string' ? p.richtextDescription.trim() : '') || null,
    url: jobUrl(slug, p.id),
    posted_at: published || p.createdAt || null,
    raw_data: { id: p.id, slug, job_id: p.jobId || null, team: teams[0] || null },
  };
}

/** A posting page's JobPosting JSON-LD as a job, for a page whose flight payload could not be read. */
function toJobFromLd(ld, slug, id) {
  const v = (ld.baseSalary && ld.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const places = [...new Set((Array.isArray(ld.jobLocation) ? ld.jobLocation : [ld.jobLocation]).filter(Boolean).map((pl) => {
    const a = pl.address || {};
    const country = a.addressCountry && (a.addressCountry.name || a.addressCountry);
    return [a.addressLocality, a.addressRegion, country].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join(', ');
  }).filter(Boolean))];
  const types = (Array.isArray(ld.employmentType) ? ld.employmentType : [ld.employmentType]).filter(Boolean);
  return {
    external_id: `deel_${id}`,
    title: String(ld.title || '').trim(),
    department: null,
    location: places.length ? places.join(' / ') : null,
    workplace_type: /TELECOMMUTE/i.test(String(ld.jobLocationType || '')) || (places.length > 0 && places.every((s) => /^remote\b/i.test(s))) ? 'remote' : null,
    employment_type: types.length ? types.map((t) => LD_EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (ld.baseSalary && ld.baseSalary.currency) || null : null,
    salary_interval: min || max ? LD_INTERVAL[String(v.unitText || '').toUpperCase()] || null : null,
    description: (typeof ld.description === 'string' ? ld.description.trim() : '') || null,
    url: jobUrl(slug, id),
    posted_at: ld.datePosted || null,
    raw_data: { id, slug, job_id: null, team: null },
  };
}

// One posting page as a job; null when the posting is gone. Anything else unreadable throws (retry).
async function readJob(slug, id) {
  const r = await getPage(jobUrl(slug, id));
  if (r.status === 404 || r.status === 410) return null;
  if (r.status !== 200) throw new Error(`Deel HTTP ${r.status} on a posting (retry)`);
  if (isJobNotFound(r.body)) return null;
  const p = parseJobPage(r.body);
  if (p && p.id === id) return { job: toJob(p, slug), ld: parsePosting(r.body) };
  const ld = parsePosting(r.body);
  if (ld && ld.title) return { job: toJobFromLd(ld, slug, id), ld };
  throw new Error('Deel unexpected posting page (retry)');
}

// The board through its sitemap and posting pages: for an employer whose board URL leads to its own site.
async function fetchViaSitemap(slug) {
  const r = await getPage(`${careerUrl(slug)}/sitemap.xml`, 'application/xml,text/xml');
  if (r.status === 404) throw new Error('Deel HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`Deel HTTP ${r.status} on the sitemap (retry)`);
  if (!/<urlset\b/.test(r.body)) throw new Error('Deel unexpected sitemap (retry)');
  const ids = parseSitemap(r.body);
  const jobs = [];
  let org = null;
  for (const id of ids.slice(0, MAX_DETAILS)) {
    const got = await readJob(slug, id);
    if (!got) continue;
    jobs.push(got.job);
    if (!org && got.ld && got.ld.hiringOrganization) org = got.ld.hiringOrganization;
  }
  return { jobs, meta: { companyName: (org && org.name) || null, logoUrl: (org && org.logo) || null, capped: ids.length > MAX_DETAILS } };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const r = await getPage(careerUrl(slug));
  if (r.status === 404) throw new Error('Deel HTTP 404 (not found)');
  if (r.status >= 300 && r.status < 400) {
    let host = '';
    try { host = new URL(r.location, BASE).hostname.toLowerCase(); } catch { /* no location */ }
    // The employer's own careers site stands in front of the board; the sitemap still lists it.
    if (host && host !== 'jobs.deel.com') return fetchViaSitemap(slug);
    throw new Error(`Deel HTTP ${r.status} redirect (retry)`);
  }
  if (r.status !== 200) throw new Error(`Deel HTTP ${r.status} (retry)`);
  if (isBoardNotFound(r.body)) throw new Error('Deel HTTP 404 (not found): Job Board Not Found');
  const board = parseBoardPage(r.body);
  if (!board) throw new Error('Deel unexpected page (retry)');
  const seen = new Set();
  const jobs = [];
  for (const p of board.postings) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    jobs.push(toJob(p, slug));
  }
  const s = board.settings;
  return { jobs, meta: { companyName: s.preferredOrganizationName || null, logoUrl: (s.shouldShowLogo !== false && s.lightModeLogoUrl) || null, capped: false } };
}

/**
 * Full text of one posting, for the description backfill. Returns the HTML, or 'SKIP' when the
 * posting is gone or has no body. A passing fault throws, so it is tried again.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(new RegExp(`^https?://jobs\\.deel\\.com/(?:job-boards/)?([a-z0-9][a-z0-9._-]*)/job-details/(${UUID})(?:[/?#]|$)`, 'i'));
  if (!m) return 'SKIP';
  const got = await readJob(m[1], m[2].toLowerCase());
  const d = got && got.job.description;
  return d && d.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, toJobFromLd, slugOf, careerUrl, flightRows, parseBoardPage, parseJobPage, parsePosting, parseSitemap, isBoardNotFound, isJobNotFound, fetchTimeoutMs, boardLogo: true };
