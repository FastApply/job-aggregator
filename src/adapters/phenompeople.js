// Phenom (Phenom People) adapter — career sites on the employer's own domain, one site per locale path:
//   https://careers.adobe.com/us/en/search-results, https://careers.justeattakeaway.com/global/en/search-results,
//   https://careers.phenom.com/us/en/search-results.
// slug = "{host}/{country}/{lang}", the host plus the two-part locale path, e.g. "careers.adobe.com/us/en".
// A host alone is not a slug: the locale path differs per site (us/en, global/en) and a wrong one 303s away.
//
// Read 2026-12-08:
//   GET {site}/search-results?from=N&s=1 -> HTML with  phApp.ddo = {eagerLoadRefineSearch: {status, hits,
//       totalHits, data: {jobs: [{jobId, jobSeqNo, reqId, title, location, city, state, country,
//       multi_location: [..], category, department, type, postedDate, descriptionTeaser, applyUrl}]}},
//       siteConfig, ...}. Always 10 jobs a page (a size parameter is ignored); from past the end gives 0.
//   POST https://{host}/widgets  {"ddoKey":"refineSearch","from":N,"size":500,"jobs":true,"lang":"en_us",
//       "country":"us","pageName":"search-results",...} -> {refineSearch: {status, hits, totalHits,
//       data: {jobs: [same rows]}}}. This is the listing call the site's own page makes; it needs no
//       token or cookie and honours size (100 and 500 both answered whole; 500 is used). It is used for
//       every page after the first, because 10 a page is 50x the requests; when it fails or its total disagrees
//       with the page's, the adapter falls back to the plain GET pages.
//   GET {site}/job/{jobId}/{any-title} -> HTML with  phApp.ddo = {jobDetail: {data: {job: {description
//       (HTML), remote, companyName, ats, applyUrl, ...}}}} and a JobPosting JSON-LD whose description
//       is the same text entity-escaped. A closed job answers 410 (jobDetail.data.job is empty).
// No list row carries the full text (descriptionTeaser only), so descriptions cost one request per job.
// jobSeqNo = refNum + jobId + site type + locale (ADOBUSR171588EXTERNALENUS) and is the stable id.
// applyUrl, when present, is the employer's real ATS (Adobe -> adobe.wd5.myworkdayjobs.com), so a
// Phenom site can be a second front door to jobs another adapter already crawls.
// An unknown locale path 303s to the site's default locale; read as not found.
// So a board costs 1 request + 1 per 500 jobs (or 1 per 10 on the GET fallback) + 1 per job (first MAX_DETAILS).
const { decodeEntities } = require('./html-entities');

const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API_SIZE = 500;
const MAX_API_CALLS = 40; // 20,000 jobs through /widgets in one pass, or 10,000 walked twice
const MAX_GET_PAGES = 100; // 1,000 jobs when only the 10-a-page GET works
// Posting pages read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.PHENOMPEOPLE_GAP_MS || 600);
// The shared queue makes a big board slow (400 postings at 600 ms = 4 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: the sites are one Phenom platform, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Phenom's own asset and product hosts, never a career site.
const VENDOR_HOSTS = /^(?:www\.|cdn\.|assets\.|pp-cdn\.|content-us\.)?phenom(?:people)?\.com$/;
const HOST = '(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,24}';
const LOCALE = '[a-z]{2,12}(?:-[a-z]{2,4})?/[a-z]{2}(?:[-_][a-z]{2,4})?';
const SLUG = new RegExp(`^(${HOST})/(${LOCALE})(?:/.*)?$`);

/** "careers.adobe.com/us/en" or any search-results / job URL of the site, as "{host}/{country}/{lang}". */
function slugOf(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/^[^@/]*@/, '').replace(/^https?:\/\//, '').replace(/[?#].*$/, '');
  const m = s.match(SLUG);
  if (!m || m[1].length > 120 || VENDOR_HOSTS.test(m[1])) throw new Error(`Phenom HTTP 404 (not found): bad slug "${raw}"`);
  return `${m[1]}/${m[2]}`;
}

const baseOf = (slug) => `https://${slug}`;
const careerUrl = (slug) => `${baseOf(slug)}/search-results`;

// One request through the queue, without following redirects. Returns {status, body, location}.
async function request(url, init = {}) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { ...init, headers: { 'user-agent': UA, accept: 'text/html', ...(init.headers || {}) }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Phenom network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let body = '';
    if (res.status === 200) {
      try { body = await res.text(); } catch (e) { throw new Error(`Phenom network error (retry): ${e.message}`); }
    }
    return { status: res.status, body, location: res.headers.get('location') || null };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// The JSON value that starts at i (an object), read by matching braces outside strings.
function jsonAt(src, i) {
  let depth = 0;
  let inStr = false;
  for (let k = i; k < src.length; k++) {
    const c = src[k];
    if (inStr) {
      if (c === '\\') k++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(src.slice(i, k + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/** phApp.ddo of a page, or null when the page has none (not a Phenom page). */
function parseDdo(html) {
  const m = html.match(/phApp\.ddo\s*=\s*(?=\{)/);
  if (!m) return null;
  const d = jsonAt(html, m.index + m[0].length);
  return d && typeof d === 'object' ? d : null;
}

// A refineSearch answer (the page's eagerLoadRefineSearch, or /widgets' refineSearch) as {jobs, total}.
function searchOf(r) {
  if (!r || typeof r !== 'object' || !r.data || !Array.isArray(r.data.jobs)) return null;
  if (r.status !== undefined && Number(r.status) !== 200) return null;
  const total = Number(r.totalHits);
  return { jobs: r.data.jobs.filter((j) => j && typeof j === 'object' && j.jobId), total: Number.isFinite(total) ? total : null };
}

/** A search-results page: {jobs, total}, or null when the page carries no job search. */
function parseListPage(html) {
  const d = parseDdo(html);
  return d ? searchOf(d.eagerLoadRefineSearch) : null;
}

/** A /widgets refineSearch answer (parsed JSON): {jobs, total}, or null when it is not one. */
function parseWidget(json) {
  return json && typeof json === 'object' ? searchOf(json.refineSearch) : null;
}

/** The site's name as the page gives it (og:site_name), or null. */
function siteName(html) {
  const m = html.match(/<meta[^>]*property="og:site_name"[^>]*content="([^"]*)"/) || html.match(/<meta[^>]*content="([^"]*)"[^>]*property="og:site_name"/);
  return (m && text(m[1])) || null;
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

/**
 * A posting page as the detail record: phApp.ddo.jobDetail.data.job (with its HTML description), or,
 * when the page has only the JSON-LD, {description} from it. null when the page is not an open posting.
 */
function parseJobPage(html) {
  const d = parseDdo(html);
  const job = d && d.jobDetail && d.jobDetail.data && d.jobDetail.data.job;
  if (job && typeof job === 'object' && typeof job.description === 'string' && job.description.trim()) return job;
  const p = parsePosting(html);
  if (p && typeof p.description === 'string' && p.description.trim()) {
    return { ...(job && typeof job === 'object' ? job : {}), description: decodeEntities(p.description).trim() };
  }
  return null;
}

const isoDate = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : null);
const titleSlug = (t) => String(t || '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'job';

function rowLocation(j) {
  const multi = (Array.isArray(j.multi_location) ? j.multi_location : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  const out = [...new Set(multi)];
  if (out.length > 1) return out.length > 5 ? `${out.slice(0, 5).join(' / ')} / +${out.length - 5} more` : out.join(' / ');
  const one = out[0] || j.location || j.cityStateCountry || [j.city, j.state, j.country].filter((x) => typeof x === 'string' && x.trim()).join(', ');
  return (typeof one === 'string' && one.trim()) || null;
}

function workplaceOf(j, d) {
  const s = [j.workplaceType, j.workLocationType, j.locationType, j.remoteType, d.workplaceType, d.remoteType].filter((x) => typeof x === 'string').join(' | ');
  if (/\bhybrid\b/i.test(s)) return 'hybrid';
  if (/\bremote\b/i.test(s) || /^(yes|true|remote)$/i.test(String(d.remote || j.remote || '').trim())) return 'remote';
  if (/\bon-?site\b/i.test(s)) return 'onsite';
  return null;
}

/**
 * A list row (and its posting's detail record, when it was read) as a job.
 * @param {object} j a refineSearch data.jobs[] row
 * @param {string} slug "{host}/{country}/{lang}"
 * @param {object|null} d parseJobPage() of the posting page
 */
function toJob(j, slug, d) {
  d = d || {};
  const id = String(j.jobId);
  const host = slug.split('/')[0];
  const str = (x) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  return {
    external_id: `phenompeople_${str(j.jobSeqNo) || `${host}_${id}`}`,
    title: String(j.title || d.title || '').trim(),
    department: str(j.department) || str(j.category) || str(d.category) || null,
    location: rowLocation(j),
    workplace_type: workplaceOf(j, d),
    employment_type: str(j.type) || str(d.type) || null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: str(d.description),
    url: `${baseOf(slug)}/job/${encodeURIComponent(id)}/${titleSlug(j.title)}`,
    posted_at: isoDate(j.postedDate) || isoDate(j.dateCreated) || isoDate(d.postedDate),
    raw_data: { id, slug, job_seq_no: str(j.jobSeqNo), req_id: str(j.reqId), apply_url: str(j.applyUrl) || str(d.applyUrl), source_ats: str(d.ats) },
  };
}

async function getSearchPage(slug, from) {
  const base = baseOf(slug);
  const r = await request(`${base}/search-results?from=${from}&s=1`);
  if (r.status === 404 || r.status === 410) throw new Error('Phenom HTTP 404 (not found)');
  if (r.status >= 300 && r.status < 400) {
    // An unknown locale path goes to the site's default locale; a retired site goes elsewhere.
    let to = '';
    try { const u = new URL(r.location, base); to = u.hostname + u.pathname; } catch { /* no location */ }
    throw new Error(`Phenom HTTP 404 (not found): board redirects to ${to || 'nowhere'}`);
  }
  if (r.status !== 200) throw new Error(`Phenom HTTP ${r.status} (retry)`);
  const page = parseListPage(r.body);
  if (!page) throw new Error('Phenom unexpected page (retry)');
  return { ...page, html: r.body };
}

// One page of the site's own listing call. Returns {jobs, total} or null when it did not answer as expected.
async function getWidgetPage(slug, from) {
  const [host, country, lang] = slug.split('/');
  const body = {
    lang: `${lang.replace('-', '_')}_${country}`, deviceType: 'desktop', country, pageName: 'search-results', ddoKey: 'refineSearch',
    sortBy: '', subsearch: '', from, jobs: true, counts: false, all_fields: [], size: API_SIZE, clearAll: false, jdsource: 'facets',
    isSliderEnable: false, keywords: '', global: true, selected_fields: {}, locationData: {},
  };
  let r;
  try {
    r = await request(`https://${host}/widgets`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch { return null; }
  if (r.status !== 200) return null;
  try { return parseWidget(JSON.parse(r.body)); } catch { return null; }
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const first = await getSearchPage(slug, 0);
  const total = first.total;
  const rows = [];
  const seen = new Set();
  const add = (list) => {
    let added = 0;
    for (const j of list) {
      const key = String(j.jobSeqNo || j.jobId);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(j);
      added++;
    }
    return added;
  };
  let capped = false;
  if (total === null || total > first.jobs.length) {
    // The site's listing call, 100 a page, when it agrees with the page about how many jobs there are.
    const w = await getWidgetPage(slug, 0);
    const agrees = w && w.jobs.length > 0 && (total === null || w.total === null || Math.abs(w.total - total) <= Math.max(5, total * 0.05));
    if (agrees) {
      add(w.jobs);
      add(first.jobs); // anything page 1 showed that the call did not
      const want = w.total !== null ? w.total : total;
      // The order is not stable between calls (rows tie and swap pages: Adobe gave 258 distinct of
      // 272 in one pass at 100 a page), so a short board is walked a second time for the rows it missed.
      let from = w.jobs.length;
      let calls = 1;
      for (let pass = 1; pass <= 2 && !capped; pass++) {
        for (; want === null || rows.length < want; ) {
          if (calls >= MAX_API_CALLS) { capped = true; break; }
          const next = await getWidgetPage(slug, from);
          calls++;
          if (!next) throw new Error('Phenom listing call failed mid-board (retry)');
          if (!next.jobs.length) break;
          add(next.jobs);
          from += next.jobs.length;
        }
        if (want === null || rows.length >= want) break;
        from = 0;
      }
    } else {
      add(first.jobs);
      for (let n = 1; first.jobs.length > 0 && (total === null || rows.length < total); n++) {
        if (n >= MAX_GET_PAGES) { capped = true; break; }
        const next = await getSearchPage(slug, n * 10);
        if (!next.jobs.length || !add(next.jobs)) break;
      }
    }
  } else add(first.jobs);

  // Rows still missing after both passes: the set is short, so absence must not be counted from it.
  if (total !== null && rows.length < total * 0.98) capped = true;

  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  let company = siteName(first.html);
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'Phenom');
    const key = toJob(rows[i], slug, null).external_id;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let detail = null;
    if (read++ < MAX_DETAILS) {
      const r = await request(`${baseOf(slug)}/job/${encodeURIComponent(String(rows[i].jobId))}/${titleSlug(rows[i].title)}`).catch(() => null);
      if (r && r.status === 200) detail = parseJobPage(r.body);
      if (!company && detail && typeof detail.companyName === 'string' && detail.companyName.trim()) company = detail.companyName.trim();
    }
    jobs.push(toJob(rows[i], slug, detail));
  }
  return { jobs, meta: { companyName: company || null, logoUrl: null, capped } };
}

/**
 * Full text of one posting, for the description backfill (a crawl reads only the first MAX_DETAILS
 * postings of a board). Returns the HTML, or 'SKIP' when the posting is gone (404, 410, or a redirect
 * off it) or has no body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(new RegExp(`^https://(${HOST})/(${LOCALE})/job/([^/?#]+)(?:/[^?#]*)?(?:[?#]|$)`, 'i'));
  if (!m || VENDOR_HOSTS.test(m[1].toLowerCase())) return 'SKIP';
  const r = await request(`https://${m[1]}/${m[2]}/job/${m[3]}/job`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Phenom HTTP ${r.status} (retry)`);
  // 'SKIP' retires the job, so a page that is not a Phenom page at all is retried instead.
  if (!parseDdo(r.body) && !parsePosting(r.body)) throw new Error('Phenom unexpected page (retry)');
  const d = parseJobPage(r.body);
  return d && d.description && text(d.description).length >= 20 ? d.description : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseDdo, parseListPage, parseWidget, parseJobPage, parsePosting, siteName, rowLocation, fetchTimeoutMs, wantsStoredState: true };
