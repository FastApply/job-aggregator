// Paradox adapter — career sites built with Paradox "Career Site Studio" (Conversational Career Sites).
// A board is one site: https://{tenant}.sites.paradox.ai/jobs, or the employer's own domain running the
// same software (https://careers.fedex.com/jobs, https://careers.pilotcompany.com/jobs,
// https://careers.americold.com/jobs).
// slug = the tenant label ("enzo81") for {tenant}.sites.paradox.ai, or the full host ("careers.fedex.com")
// for a custom domain: a slug with a dot in it is a host, one without is a tenant.
//
// No JSON API is called; the pages are server-rendered and carry their data. Read 2026-12-08:
//   GET {site}/jobs                      -> HTML with  window.__PRELOAD_STATE__ = {jobSearch: {totalJob,
//       jobs: [{uniqueID, requisitionID, title, companyName, brandName, locations: [{city, stateAbbr,
//       countryAbbr, cityStateAbbr, locationName, isRemote, ...}], isRemote, employmentType: [],
//       applyURL, originalURL: "{title-slug}/job/{jobId}", customFields: [{cfKey, value}]}], params},
//       company: {page_attributes: {default_page_size}}}.
//   GET {site}/jobs/page/N?page_size=S   -> the same for page N. S must be one of the sizes the site
//       offers, printed on the page as page_size_options="[{&quot;value&quot;:10},{&quot;value&quot;:20}]"
//       (enzo81, Pilot, Americold: 10 or 20; FedEx: 25, 50, 100); any other value falls back to the
//       default. The largest offered size (at most 100) is used. A page past the last answers 302 to "/".
//   GET {site}/{title-slug}/job/{jobId}  -> HTML with a JobPosting JSON-LD: description (HTML),
//       datePosted, employmentType, hiringOrganization {name, logo}, jobLocation. The same text is in
//       <div class="... job-detail-content">. An unknown job answers 404.
// requisitionID is null on some sites (FedEx), so the job id is the last part of originalURL.
// applyURL is where "Apply" goes: the Paradox chat (https://olivia.paradox.ai/co/{Company}/Job?job_id=..,
// never opened here) or the employer's real ATS (Pilot -> jobs.smartrecruiters.com, Americold -> Oracle
// HCM). So a Paradox site can be a second front door to jobs another adapter already crawls.
// Unknown tenant -> 404 "Site Not Found". careers.paradox.ai (Paradox's own site) now 301s to
// workday.com, read as not found. search-careers.gm.com answers a Cloudflare challenge (403) to plain
// requests and is not readable.
// So a board costs one request, then one per page (20-100 jobs), plus one per job (first MAX_DETAILS only).
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const SITES = 'sites.paradox.ai';
const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 150; // 3,000 jobs at 20 a page, 15,000 at 100
// Posting pages read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.PARADOX_GAP_MS || 600);
// The shared queue makes a big board slow (150 pages + 400 postings at 600 ms = 6 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every site is the same Paradox app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Labels under sites.paradox.ai that are Paradox's own, and paradox.ai hosts that are not career sites.
const VENDOR_TENANTS = new Set(['www', 'cdn', 'preview', 'dev', 'vse', 'api', 'app', 'static']);
const VENDOR_HOSTS = new Set(['paradox.ai', 'www.paradox.ai', 'olivia.paradox.ai', 'cdn.sites.paradox.ai', SITES]);

/**
 * "enzo81", "enzo81.sites.paradox.ai", "careers.fedex.com", or any board / job URL of either, as the slug:
 * the tenant label for a sites.paradox.ai site, the host for a custom domain.
 */
function slugOf(raw) {
  const bad = () => new Error(`Paradox HTTP 404 (not found): bad slug "${raw}"`);
  let s = String(raw || '').trim().toLowerCase().replace(/^[^@/]*@/, '').replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');
  const hosted = s.endsWith(`.${SITES}`);
  if (hosted) s = s.slice(0, -SITES.length - 1);
  if (hosted || !s.includes('.')) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_TENANTS.has(s)) throw bad();
    return s;
  }
  // A custom domain. Anything else under paradox.ai (the chat, the CDN, preview sites) is not a board.
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(s) || s.length > 120) throw bad();
  if (VENDOR_HOSTS.has(s) || s.endsWith(`.${SITES}`) || /(^|\.)olivia\.paradox\.ai$/.test(s)) throw bad();
  return s;
}

const baseOf = (slug) => (slug.includes('.') ? `https://${slug}` : `https://${slug}.${SITES}`);
const careerUrl = (slug) => `${baseOf(slug)}/jobs`;

// GET a page, without following redirects. Returns {status, html, location}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Paradox network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let html = '';
    if (res.status === 200) {
      try { html = await res.text(); } catch (e) { throw new Error(`Paradox network error (retry): ${e.message}`); }
    }
    return { status: res.status, html, location: res.headers.get('location') || null };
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

/** window.__PRELOAD_STATE__ of a page, or null when the page has none (not a Paradox career site page). */
function parseState(html) {
  const m = html.match(/window\.__PRELOAD_STATE__\s*=\s*/);
  if (!m) return null;
  const d = jsonAt(html, m.index + m[0].length);
  return d && typeof d === 'object' && d.jobSearch && Array.isArray(d.jobSearch.jobs) ? d : null;
}

/** The page sizes the site offers (from the page-size select), ascending; [] when the page prints none. */
function pageSizes(html) {
  const m = html.match(/page_size_options="([^"]*)"/);
  if (!m) return [];
  try {
    const d = JSON.parse(decodeEntities(m[1]));
    return [...new Set((Array.isArray(d) ? d : []).map((o) => Number(o && o.value)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  } catch { return []; }
}

/**
 * One list page: {jobs (the raw rows), total, pageSize (the size the server used), sizes}, or null
 * when the page is not a job-search page.
 */
function parseListPage(html) {
  const d = parseState(html);
  if (!d) return null;
  const js = d.jobSearch;
  const def = d.company && d.company.page_attributes && Number(d.company.page_attributes.default_page_size);
  return {
    jobs: js.jobs.filter((j) => j && typeof j === 'object'),
    total: Number.isFinite(Number(js.totalJob)) ? Number(js.totalJob) : null,
    pageSize: Number(js.params && js.params.page_size) || def || js.jobs.length || 10,
    sizes: pageSizes(html),
  };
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

/** The posting text as the page shows it (the inside of div.job-detail-content), for a page with no JSON-LD text. */
function pageDescription(html) {
  const m = html.match(/<div\b[^>]*class="[^"]*\bjob-detail-content\b[^"]*"[^>]*>/);
  if (!m) return null;
  const el = divAt(html, m.index);
  if (!el) return null;
  return el.slice(m[0].length, -'</div>'.length).trim() || null;
}

/** The public id of a list row: the last part of originalURL ("{title-slug}/job/{id}"), else requisitionID, else uniqueID. */
function jobIdOf(j) {
  const m = String(j.originalURL || '').match(/\/job\/([^/?#]+)\/?$/);
  const id = (m && decodeURIComponent(m[1])) || j.requisitionID || j.uniqueID || null;
  return id ? String(id) : null;
}

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', SEASONAL: 'Seasonal', PER_DIEM: 'Per diem', VOLUNTEER: 'Volunteer' };
const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

function rowLocation(j) {
  const out = [...new Set((Array.isArray(j.locations) ? j.locations : []).map((l) => {
    if (!l) return '';
    const parts = [l.city, l.stateAbbr || l.state, l.countryAbbr || l.country].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    return parts.length ? parts.join(', ') : String(l.locationName || l.locationText || '').trim();
  }).filter(Boolean))];
  if (!out.length) return null;
  return out.length > 5 ? `${out.slice(0, 5).join(' / ')} / +${out.length - 5} more` : out.join(' / ');
}

/**
 * A list row (and its posting's JSON-LD, when it was read) as a job.
 * @param {object} j a jobSearch.jobs[] row
 * @param {string} slug
 * @param {object|null} p the JobPosting JSON-LD
 * @param {string|null} pageHtml the posting text read off the page, used when the JSON-LD has none
 */
function toJob(j, slug, p, pageHtml = null) {
  p = p || {};
  const id = jobIdOf(j);
  const locs = Array.isArray(j.locations) ? j.locations.filter(Boolean) : [];
  const remote = j.isRemote === true || (locs.length > 0 && locs.every((l) => l.isRemote === true)) || /TELECOMMUTE/i.test(String(p.jobLocationType || ''));
  const listTypes = (Array.isArray(j.employmentType) ? j.employmentType : [j.employmentType]).filter((t) => typeof t === 'string' && t.trim());
  const ldTypes = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean).map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t));
  const types = listTypes.length ? listTypes : ldTypes;
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const path = j.originalURL ? String(j.originalURL).replace(/^\/+/, '') : `job/${encodeURIComponent(id)}`;
  return {
    external_id: `paradox_${slug}_${id}`,
    title: String(j.title || '').trim() || text(p.title),
    department: null,
    location: rowLocation(j),
    workplace_type: remote ? 'remote' : null,
    employment_type: types.length ? [...new Set(types)].join(', ') : null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (p.baseSalary && p.baseSalary.currency) || null : null,
    salary_interval: min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : null,
    description: (p.description ? String(p.description).trim() : '') || pageHtml || null,
    url: `${baseOf(slug)}/${path}`,
    posted_at: p.datePosted || null,
    raw_data: { id, slug, requisition_id: j.requisitionID || null, apply_url: j.applyURL || null, company: j.companyName || null, brand: j.brandName || null },
  };
}

// A list page as {status: 'ok', page} | {status: 'end'} (past the last page); throws on anything else.
async function getListPage(slug, n, size) {
  const base = baseOf(slug);
  const url = `${base}/jobs${n > 1 ? `/page/${n}` : ''}${size ? `?page_size=${size}` : ''}`;
  const r = await getPage(url);
  if (r.status === 404 || r.status === 410) {
    if (n > 1) return { status: 'end' };
    throw new Error('Paradox HTTP 404 (not found)');
  }
  if (r.status >= 300 && r.status < 400) {
    let to = null;
    try { to = new URL(r.location, base); } catch { /* no location */ }
    // A page past the last sends the visitor to the site's front page.
    if (n > 1 && to && to.host === new URL(base).host) return { status: 'end' };
    if (to && to.host !== new URL(base).host) throw new Error(`Paradox HTTP 404 (not found): board redirects to ${to.host}`);
    throw new Error(`Paradox HTTP ${r.status} redirect (retry)`);
  }
  if (r.status !== 200) throw new Error(`Paradox HTTP ${r.status} (retry)`);
  const page = parseListPage(r.html);
  if (!page) throw new Error('Paradox unexpected page (retry)');
  return { status: 'ok', page };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const first = (await getListPage(slug, 1, null)).page;
  const rows = [];
  const seen = new Set();
  const add = (page) => {
    let added = 0;
    for (const j of page.jobs) {
      const id = jobIdOf(j);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(j);
      added++;
    }
    return added;
  };
  const total = first.total;
  let capped = false;
  // The largest page size the site offers; page 1 is read again at that size so the pages line up.
  const best = first.sizes.filter((s) => s <= MAX_PAGE_SIZE).pop() || null;
  const size = best && best > first.pageSize ? best : null;
  if (!size) add(first);
  if (total === null || total > first.jobs.length) {
    for (let n = size ? 1 : 2; ; n++) {
      if (n > MAX_PAGES) { capped = true; break; }
      const r = await getListPage(slug, n, size);
      if (r.status === 'end' || !r.page.jobs.length) break;
      const added = add(r.page);
      if (total !== null && rows.length >= total) break;
      // A full page of rows already seen means the pages are not advancing.
      if (!added && n > 1) break;
    }
  } else if (size) add(first);

  const jobs = [];
  let org = null;
  for (let i = 0; i < rows.length; i++) {
    let posting = null;
    let pageHtml = null;
    if (i < MAX_DETAILS && rows[i].originalURL) {
      const r = await getPage(`${baseOf(slug)}/${String(rows[i].originalURL).replace(/^\/+/, '')}`).catch(() => null);
      if (r && r.status === 200) {
        posting = parsePosting(r.html);
        if (!posting || !posting.description) pageHtml = pageDescription(r.html);
        const o = posting && posting.hiringOrganization;
        if (!org && o && typeof o.name === 'string' && o.name.trim()) org = { name: o.name.trim(), logo: typeof o.logo === 'string' && /^https?:\/\//.test(o.logo) ? o.logo : null };
      }
    }
    jobs.push(toJob(rows[i], slug, posting, pageHtml));
  }
  return { jobs, meta: { companyName: org ? org.name : null, logoUrl: org ? org.logo : null, capped } };
}

/**
 * Full text of one posting, for the description backfill (a crawl reads only the first MAX_DETAILS
 * postings of a board). Returns the HTML, or 'SKIP' when the posting is gone (404, 410, or a redirect
 * off it) or has no body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9.-]+)\/((?:[^/?#]+\/)?job\/[^/?#]+)\/?(?:[?#]|$)/i);
  if (!m) return 'SKIP';
  try { slugOf(m[1]); } catch { return 'SKIP'; }
  const r = await getPage(`https://${m[1].toLowerCase()}/${m[2]}`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Paradox HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  const d = (p && p.description ? String(p.description).trim() : '') || pageDescription(r.html);
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseState, parseListPage, pageSizes, parsePosting, pageDescription, jobIdOf, rowLocation, fetchTimeoutMs };
