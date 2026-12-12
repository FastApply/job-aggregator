// ApplicantPro adapter ("isolved Talent Acquisition", formerly ApplicantPro). One piece of software on
// two domain families, so this file builds both adapters (isolved.js is the second, three lines):
//   applicantpro: https://{slug}.applicantpro.com/jobs/   posting https://{slug}.applicantpro.com/jobs/{id}
//   isolved:      https://{slug}.isolvedhire.com/jobs/    posting https://{slug}.isolvedhire.com/jobs/{id}.html
// slug = the subdomain. Read 2026-12-08 (corus, lyt, kneaders, notifymd, worldlearning .applicantpro.com;
// isolved, gounion, audimoheganlake, abc .isolvedhire.com):
//   GET /jobs/ -> HTML shell with no jobs in it. It carries the board's numeric id in
//       mountingData.courierCurrentRouteData = {"domain_id":"2395","career_site_name":"Corus International",...}
//       and an og:image that is the employer's logo (/images/{root}/{domain_id}/{file}; no file = no logo).
//       An unknown subdomain 302s to /notset.php?{slug}&root=N (a disabled board adds &disabled=1).
//   GET /core/jobs/{domain_id}?getParams={"isInternal":0}   (the page's Vue JobListings component sends
//       its whole display config as that one JSON-string parameter; only isInternal matters. Without the
//       parameter the endpoint answers an HTML PHP error.)
//       -> {success, data: {jobs: [{id, title, city, abbreviation (state), iso3, jobLocation, streetAddress,
//          orgTitle, parentTitle, workplaceType ("Fully remote" / "Work from home flexibility" / "Onsite"),
//          employmentType, minSalary, maxSalary ("94,000" or "17.50", "" when unset), payTypeFrame
//          ("per year" / "per hour" / "per month" / "other"), payDetails, startDateRef ("Nov 25, 2026"),
//          endDateRef, untilFilled, jobUrl}], jobCount, displayText}}
//       Every opening in one answer: there is no pager in the component, and 63 came back at once
//       (Kneaders). jobCount is checked against the rows anyway. An empty board answers jobs: [] with
//       jobCount 0 ("Sorry, we have no current job openings.").
//   GET /core/jobs/{domain_id}/{id}/job-details  (the posting page's JobDetail component)
//       -> {success, data: {description (HTML), benefits (plain text), startDateRef, ...}}
//       An id that does not exist answers 200 with an HTML PHP error, not JSON.
//   GET /jobs/{id} -> the posting page (404 once the job is gone). Most carry a JobPosting JSON-LD with
//       the same description, some do not (2 of 6 read), so the crawl reads job-details instead.
// So a board costs 2 requests plus one per job. No key, cookie or special header is needed.
// Pay has no currency field; the page prints "$" before every amount, so USD is recorded.
const { decodeEntities } = require('./html-entities');
const { describedSet, stopIfAborted } = require('./stored-state');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Postings read per board; past that a job keeps its list row only (title, location, pay, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
// 400 postings at 600 ms is 4 minutes, so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The vendor's own hosts, never an employer board.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'admin', 'help', 'blog', 'support', 'feeds', 'login', 'secure', 'mail', 'cdn', 'static']);

const text = (s) => decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const amount = (v) => {
  const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** "Nov 25, 2026" (list) or "25-Nov-2026" (job-details) -> "2026-11-25T00:00:00.000Z"; anything else -> null. */
function parseDate(s) {
  const t = String(s || '').trim();
  const m = t.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})$/);
  const n = t.match(/^(\d{1,2})-([A-Za-z]{3})[a-z]*-(\d{4})$/);
  const [mon, day, year] = m ? [m[1], m[2], m[3]] : n ? [n[2], n[1], n[3]] : [];
  const mm = MONTHS[String(mon || '').toLowerCase()];
  if (!mm || Number(day) < 1 || Number(day) > 31) return null;
  return `${year}-${String(mm).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`;
}

function workplaceOf(s) {
  const t = String(s || '').toLowerCase();
  if (!t) return null;
  if (/hybrid|flexib/.test(t)) return 'hybrid';
  if (/remote|work from home/.test(t)) return 'remote';
  if (/on-?site|in[- ]?person|in[- ]office/.test(t)) return 'onsite';
  return null;
}

const INTERVAL = { 'per year': 'year', 'per hour': 'hour', 'per month': 'month', 'per week': 'week', 'per day': 'day' };

/**
 * Where a list row says the job is. The page shows "city, state, country" (iso3) and that is used
 * when there is a city; "Remote" is not a city. Without one, the free-text jobLocation is kept
 * minus its postal code ("El Salvador, 11101", "00000, US").
 */
function rowLocation(r) {
  const city = text(r.city);
  if (city && !/^remote$/i.test(city)) return [city, text(r.abbreviation), text(r.iso3)].filter(Boolean).join(', ');
  const parts = text(r.jobLocation).split(',').map((p) => p.trim()).filter((p) => p && !/^\d+$/.test(p) && !/^remote( \d+)?$/i.test(p));
  return parts.join(', ') || text(r.iso3) || null;
}

/** The numeric board id, name and logo off a board (or posting) page; null when it is not a board page. */
function parseBoardPage(html) {
  const m = String(html || '').match(/courierCurrentRouteData\s*=\s*(\{[^\n]*?\})\s*;/);
  let d = null;
  if (m) { try { d = JSON.parse(m[1]); } catch { d = null; } }
  const id = (d && String(d.domain_id || '')) || (String(html || '').match(/\bdomainId\s*:\s*(\d+)/) || [])[1] || '';
  if (!/^\d+$/.test(id) || id === '0') return null;
  // og:image is /images/{root}/{domain_id}/{file}; a board with no logo has the bare folder.
  const logo = (html.match(/<meta property="og:image:secure_url"\s+content="(https:\/\/[^"]+\/images\/\d+\/\d+\/[^"/]+)"/) || [])[1];
  const name = d && (text(d.career_site_name) || text(d.organization_name));
  return { domainId: id, companyName: name || null, logoUrl: logo || null };
}

/** The posting text of a job-details answer: the description, then the benefits line the page shows under it. */
function detailDescription(d) {
  if (!d || typeof d !== 'object') return null;
  const body = String(d.description || d.advertisingDescriptionHtml || '').trim();
  const benefits = text(d.benefits);
  const out = [body, benefits ? `<p><strong>Benefits:</strong> ${benefits.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>` : ''].filter(Boolean).join('\n');
  return text(out) ? out : null;
}

/** The JobPosting JSON-LD description of a posting page (HTML), or null when the page has none. */
function pageDescription(html) {
  for (const m of String(html || '').matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) {
      if (x && x['@type'] === 'JobPosting' && typeof x.description === 'string' && text(x.description)) return x.description.trim();
    }
  }
  return null;
}

/**
 * Build the adapter for one domain family.
 * @param {{ats: string, name: string, domain: string, jobSuffix?: string, gapEnv: string}} o
 */
function create({ ats, name, domain, jobSuffix = '', gapEnv }) {
  const MIN_GAP_MS = Number(process.env[gapEnv] || 600);
  const hostRe = new RegExp(`^(?:https?://)?([a-z0-9-]+)\\.${domain.replace(/\./g, '\\.')}(?:[:/?#]|$)`);
  const jobRe = new RegExp(`^https?://([a-z0-9-]+)\\.${domain.replace(/\./g, '\\.')}/jobs/(\\d+)(?:\\.html)?(?:[/?#]|$)`, 'i');

  // One queue for the whole process: every board is the same app on the same servers, so boards take turns.
  let nextAt = 0;
  async function turn() {
    const now = Date.now();
    const at = Math.max(now, nextAt);
    nextAt = at + MIN_GAP_MS;
    if (at > now) await sleep(at - now);
  }

  function slugOf(slug) {
    let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
    const m = s.match(hostRe);
    if (m) s = m[1];
    if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`${name} HTTP 404 (not found): bad slug "${slug}"`);
    return s;
  }

  const baseOf = (slug) => `https://${slug}.${domain}`;
  const careerUrl = (slug) => `${baseOf(slugOf(slug))}/jobs/`;
  const jobUrl = (slug, id) => `${baseOf(slug)}/jobs/${id}${jobSuffix}`;

  // GET, without following redirects. Returns {status, body, location}.
  async function get(url, accept) {
    for (let attempt = 1; ; attempt++) {
      await turn();
      let res;
      try {
        res = await fetch(url, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
      } catch (e) {
        throw new Error(`${name} network error (retry): ${e.message}`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
      let body = '';
      if (res.status === 200) {
        try { body = await res.text(); } catch (e) { throw new Error(`${name} network error (retry): ${e.message}`); }
      }
      return { status: res.status, body, location: res.headers.get('location') || null };
    }
  }

  /** The board page -> {domainId, companyName, logoUrl}. */
  async function getBoard(slug) {
    const r = await get(`${baseOf(slug)}/jobs/`, 'text/html');
    if (r.status === 404 || r.status === 410) throw new Error(`${name} HTTP 404 (not found)`);
    if (r.status >= 300 && r.status < 400) {
      // An unknown or disabled board is sent to /notset.php?{slug}&root=N.
      if (/\/notset\.php/i.test(r.location || '')) throw new Error(`${name} HTTP 404 (not found): no such board`);
      let host = '';
      try { host = new URL(r.location, baseOf(slug)).hostname.toLowerCase(); } catch { /* no location */ }
      throw new Error(`${name} HTTP ${r.status} redirect to ${host || 'nowhere'} (retry)`);
    }
    if (r.status !== 200) throw new Error(`${name} HTTP ${r.status} (retry)`);
    const board = parseBoardPage(r.body);
    if (!board) throw new Error(`${name} unexpected page (retry)`);
    return board;
  }

  async function getJson(url) {
    const r = await get(url, 'application/json, text/plain, */*');
    if (r.status !== 200) return { status: r.status, json: null };
    let json = null;
    try { json = JSON.parse(r.body); } catch { json = null; } // a PHP error page comes back as 200 HTML
    return { status: 200, json };
  }

  /** The description of one posting through job-details: HTML, or null when it cannot be read. */
  async function getDetail(slug, domainId, id) {
    const r = await getJson(`${baseOf(slug)}/core/jobs/${domainId}/${id}/job-details`);
    if (r.status !== 200) throw new Error(`${name} HTTP ${r.status} (retry)`);
    return r.json && r.json.success && r.json.data && String(r.json.data.id) === String(id) ? r.json.data : null;
  }

  /**
   * A list row (and its job-details answer, when it was read) as a job.
   * @param {object} r a row of /core/jobs/{domain_id}
   * @param {string} slug
   * @param {object|null} d the job-details data
   */
  function toJob(r, slug, d = null) {
    const min = amount(r.minSalary);
    const max = amount(r.maxSalary);
    const dept = [text(r.parentTitle), text(r.orgTitle)].filter(Boolean).join(' - ');
    return {
      external_id: `${ats}_${r.id}`,
      title: text(r.title),
      department: dept || null,
      location: rowLocation(r),
      workplace_type: workplaceOf(r.workplaceType),
      employment_type: text(r.employmentType) || null,
      salary_min: min,
      salary_max: max,
      salary_currency: min || max ? 'USD' : null,
      salary_interval: min || max ? INTERVAL[String(r.payTypeFrame || '').toLowerCase()] || null : null,
      description: detailDescription(d),
      url: jobUrl(slug, r.id),
      posted_at: parseDate(r.startDateRef) || parseDate(d && d.startDateRef),
      raw_data: {
        id: r.id, slug, domain_id: r.siteId || null, pay_type: r.payType || null, pay_details: text(r.payDetails) || null,
        classification: r.classification || null, closes: r.untilFilled ? null : parseDate(r.endDateRef),
      },
    };
  }

  /** The rows of a /core/jobs/{domain_id} answer: {rows, count}; throws (retry) when it is not one. */
  function parseList(json) {
    const data = json && json.success === true && json.data;
    if (!data || !Array.isArray(data.jobs)) throw new Error(`${name} unexpected answer (retry)`);
    const seen = new Set();
    const rows = [];
    for (const r of data.jobs) {
      if (!r || !/^\d+$/.test(String(r.id)) || seen.has(String(r.id))) continue;
      seen.add(String(r.id));
      rows.push(r);
    }
    return { rows, count: Number(data.jobCount) || 0 };
  }

  async function fetchJobs(rawSlug, opts = {}) {
    const slug = slugOf(rawSlug);
    const board = await getBoard(slug);
    const params = encodeURIComponent(JSON.stringify({ isInternal: 0 }));
    const r = await getJson(`${baseOf(slug)}/core/jobs/${board.domainId}?getParams=${params}`);
    if (r.status !== 200) throw new Error(`${name} HTTP ${r.status} (retry)`);
    const { rows, count } = parseList(r.json);
    // A posting already stored with text is not read again; it comes back seen-only.
    const described = describedSet(opts);
    const jobs = [];
    let read = 0;
    for (let i = 0; i < rows.length; i++) {
      stopIfAborted(opts, name);
      const key = `${ats}_${rows[i].id}`;
      if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
      let d = null;
      if (read++ < MAX_DETAILS) d = await getDetail(slug, board.domainId, rows[i].id).catch(() => null);
      jobs.push(toJob(rows[i], slug, d));
    }
    // The answer has always been the whole board; if it ever is not, say so instead of losing jobs quietly.
    return { jobs, meta: { companyName: board.companyName, logoUrl: board.logoUrl, capped: count > rows.length } };
  }

  /**
   * Full text of one posting, for the description backfill. Reads the posting page (which 404s once
   * the job is gone): its JSON-LD description when it has one, else job-details with the board id the
   * page names. Returns the HTML, or 'SKIP' when the posting is gone, closed or has no body. A passing
   * fault throws, so the row is tried again next cycle.
   */
  async function fetchDescription(url) {
    const m = String(url || '').match(jobRe);
    if (!m || VENDOR_HOSTS.has(m[1].toLowerCase())) return 'SKIP';
    const slug = m[1].toLowerCase();
    const r = await get(jobUrl(slug, m[2]), 'text/html');
    if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
    if (r.status !== 200) throw new Error(`${name} HTTP ${r.status} (retry)`);
    if (/\bisActiveJob\s*:\s*false\b/.test(r.body)) return 'SKIP';
    let d = pageDescription(r.body);
    if (!d) {
      const board = parseBoardPage(r.body);
      if (!board) throw new Error(`${name} unexpected page (retry)`);
      d = detailDescription(await getDetail(slug, board.domainId, m[2]));
    }
    return d && text(d).length >= 20 ? d : 'SKIP';
  }

  return { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseList, parseBoardPage, detailDescription, pageDescription, rowLocation, parseDate, workplaceOf, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
}

module.exports = {
  ...create({ ats: 'applicantpro', name: 'ApplicantPro', domain: 'applicantpro.com', gapEnv: 'APPLICANTPRO_GAP_MS' }),
  create,
};
