// Hirebridge adapter — career centers at https://recruit.hirebridge.com/v3/CareerCenter/v2/?cid={cid}.
// slug = the numeric company id (cid). A posting lives at
// https://recruit.hirebridge.com/v3/careercenter/v2/details.aspx?jid={jid}&cid={cid} (locvalue and
// bid are optional and only pick the location / business-unit branding of the same posting).
//
// The career center is an ASP.NET page that draws its list in the browser from a public JSON API,
// so there is no __VIEWSTATE postback to make. Read 2026-12-08:
//   GET https://hbapi.hirebridge.com/careercenter/v2/GetJobListings?cid={cid}&language=en&startrow=1&endrow=5000
//     -> a JSON *string* holding the array (the page JSON.parse()s the answer twice). Each row is
//        one posting at one location: {companyname, joblistid, jobtitle, jobloc (the locvalue),
//        joblocname, location {name, city, state, country, isremote}, additionalLocations,
//        jobdeptname, jobcatname, jobtypename ("Part Time/Full Time"), jobindeedremotetypename
//        ("WFH Flexible"), busunit / busunitname (the bid), description (HTML, whole), skills,
//        benefits, wagenotice ("$16.90-$19.00"), publicdate ("11/3/2023"), url, applyurl,
//        joblist {externalpaylow, externalpayhigh, jobsalarytypename, ...}}.
//        startrow/endrow page it (the page asks 5,000 at a time); one cid covers every business
//        unit, so bid is not part of the slug. A posting open at several locations repeats with
//        the same joblistid and a different jobloc (Traffic Planning and Design: 101 rows, 76
//        postings); those rows become one job.
//     -> an unknown cid and a tenant with nothing open both answer "[]" (HTTP 200), so on an empty
//        answer the career center itself is asked: an unknown cid 302s to /v3/Error/404.aspx.
//     -> a non-numeric cid is HTTP 500.
//   The posting page has a JobPosting JSON-LD with the same description, so it is never fetched.
// So a board costs one request (two when it is empty). cid 7747 (Out West Restaurant Group, the
// Outback Steakhouse franchisee): 324 postings, 4 MB, about 5 s.
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API = 'https://hbapi.hirebridge.com/careercenter/v2';
const SITE = 'https://recruit.hirebridge.com/v3';
const BATCH = 5000; // rows per request, as the career center asks
const MAX_BATCHES = 4; // 20,000 rows
const MIN_GAP_MS = Number(process.env.HIREBRIDGE_GAP_MS || 750);
// A big tenant is up to four 5,000-row answers of several MB each, past the crawler's 60 s default.
const fetchTimeoutMs = 5 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every tenant is the same Hirebridge API, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

function slugOf(slug) {
  let s = String(slug || '').trim();
  if (/hirebridge\.com/i.test(s)) {
    const m = /^(?:https?:\/\/)?[a-z0-9.-]*hirebridge\.com\//i.test(s) && s.match(/[?&]cid=(\d+)(?:[&#]|$)/i);
    s = m ? m[1] : '';
  }
  if (!/^\d{1,9}$/.test(s)) throw new Error(`Hirebridge HTTP 404 (not found): bad slug "${slug}"`);
  return String(Number(s));
}

const careerUrl = (slug) => `${SITE}/CareerCenter/v2/?cid=${slugOf(slug)}`;
const jobUrl = (cid, jid) => `${SITE}/careercenter/v2/details.aspx?jid=${jid}&cid=${cid}`;

// GET, without following redirects. Returns {status, body, location}.
async function get(url, accept) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Hirebridge network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let body = '';
    if (res.status === 200) {
      try { body = await res.text(); } catch (e) { throw new Error(`Hirebridge network error (retry): ${e.message}`); }
    }
    return { status: res.status, body, location: res.headers.get('location') || null };
  }
}

/** The rows of a GetJobListings answer (a JSON string holding the array, or the array itself). */
function parseListings(body) {
  let d;
  try {
    d = JSON.parse(body);
    if (typeof d === 'string') d = JSON.parse(d);
  } catch {
    throw new Error('Hirebridge unexpected answer (retry)');
  }
  if (!Array.isArray(d)) throw new Error('Hirebridge unexpected answer (retry)');
  return d.filter((r) => r && r.joblistid);
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const clean = (s) => (typeof s === 'string' && s.trim() ? s.trim() : null);

// A location object as "City, ST, US"; a place with no city keeps its name ("NYC Midtown"), a remote one is dropped.
function placeOf(loc) {
  if (!loc || loc.isremote) return null;
  if (clean(loc.city)) return [loc.city, loc.state, loc.country].map(clean).filter(Boolean).join(', ');
  const name = clean(loc.name);
  return name && !/^remote$/i.test(name) ? name : null;
}

const amount = (v) => {
  const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

function intervalOf(words, min, max) {
  if (/\b(?:hour|hourly|hr)\b/i.test(words)) return 'hour';
  if (/\b(?:year|yearly|annual|annually|annum|salary)\b/i.test(words)) return 'year';
  if (max < 200) return 'hour';
  if (min >= 10000) return 'year';
  return null;
}

/**
 * Pay off a wage notice: "$16.90-$19.00", "$16.90-$16.90 Plus Tips", "$57,784 -$60,000".
 * The notice rarely says per what, so the unit is read from its words when it has them and
 * otherwise from the size: under 200 is an hourly rate, 10,000 and up a yearly one.
 */
function parsePay(notice) {
  const s = String(notice || '');
  const m = s.match(/\$\s*([\d,]+(?:\.\d+)?)(?:\s*(?:-|–|—|to)\s*\$?\s*([\d,]+(?:\.\d+)?))?/i);
  const min = m ? amount(m[1]) : null;
  if (!min) return { min: null, max: null, currency: null, interval: null };
  const max = (m[2] && amount(m[2])) || min;
  return { min, max, currency: 'USD', interval: intervalOf(s, min, max) };
}

// "11/3/2023" -> "2023-11-03T00:00:00.000Z"
function isoDate(s) {
  const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Rows grouped by posting (joblistid), in first-seen order: [[row, ...], ...]. */
function groupRows(rows) {
  const by = new Map();
  for (const r of rows) {
    const id = String(r.joblistid);
    if (!by.has(id)) by.set(id, []);
    by.get(id).push(r);
  }
  return [...by.values()];
}

/**
 * One posting as a job.
 * @param {object|object[]} rows the API row, or every row of the posting (one per location)
 */
function toJob(rows, cid) {
  rows = Array.isArray(rows) ? rows : [rows];
  const r = rows[0];
  const jl = r.joblist || {};
  const locs = rows.flatMap((x) => [x.location, ...(Array.isArray(x.additionalLocations) ? x.additionalLocations : [])]).filter(Boolean);
  const places = [...new Set(locs.map(placeOf).filter(Boolean))];
  const remoteType = clean(r.jobindeedremotetypename) || clean(jl.jobindeedremotetypename) || '';
  const anyRemote = locs.some((l) => l.isremote) || /^remote$/i.test(clean(r.joblocname) || '');
  let workplace = null;
  if (/hybrid|flex/i.test(remoteType)) workplace = 'hybrid';
  else if (/remote|wfh|home/i.test(remoteType) || (anyRemote && !places.length)) workplace = 'remote';
  const low = amount(jl.externalpaylow);
  const high = amount(jl.externalpayhigh);
  const pay = low || high
    ? { min: low || high, max: high || low, currency: clean(jl.jobcurrencytypename) || 'USD', interval: intervalOf(String(jl.jobsalarytypename || ''), low || high, high || low) }
    : parsePay(clean(r.wagenotice) || clean(jl.externalsalary) || '');
  const parts = [r.description, r.skills, r.benefits].filter((h) => text(h));
  const jid = String(r.joblistid);
  return {
    external_id: `hirebridge_${jid}`,
    title: String(r.jobtitle || '').trim(),
    department: clean(r.jobdeptname) || clean(r.jobcatname) || null,
    location: places.length ? places.join(' / ') : null,
    workplace_type: workplace,
    employment_type: clean(r.jobtypename),
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.currency,
    salary_interval: pay.interval,
    description: parts.length ? parts.map((h) => String(h).trim()).join('\n') : null,
    url: jobUrl(cid, jid),
    posted_at: isoDate(r.publicdate) || isoDate(r.createdate),
    raw_data: {
      id: jid,
      cid: String(cid),
      requisition_id: clean(r.joblistintnum),
      business_unit: clean(r.busunitname),
      bid: clean(r.busunit),
      locvalues: [...new Set(rows.map((x) => clean(String(x.jobloc || ''))).filter(Boolean))],
      wage_notice: clean(r.wagenotice),
    },
  };
}

// Is this cid a real career center? Asked only when the API has no rows for it.
async function boardExists(cid) {
  const r = await get(`${SITE}/CareerCenter/v2/?cid=${cid}`, 'text/html');
  if (r.status === 404 || (r.status >= 300 && r.status < 400 && /\/Error\/404/i.test(r.location || ''))) return false;
  if (r.status === 200 && /GetJobListings\?cid=|id="aspnetForm"/.test(r.body)) return true;
  throw new Error(`Hirebridge HTTP ${r.status} on the career center (retry)`);
}

async function fetchJobs(rawSlug) {
  const cid = slugOf(rawSlug);
  const rows = [];
  let capped = false;
  for (let batch = 0; ; batch++) {
    const start = batch * BATCH + 1;
    const r = await get(`${API}/GetJobListings?cid=${cid}&language=en&startrow=${start}&endrow=${start + BATCH - 1}`, 'application/json');
    if (r.status === 404) throw new Error('Hirebridge HTTP 404 (not found)');
    if (r.status !== 200) throw new Error(`Hirebridge HTTP ${r.status} (retry)`);
    const got = parseListings(r.body);
    rows.push(...got);
    if (got.length < BATCH) break;
    if (batch + 1 >= MAX_BATCHES) { capped = true; break; }
  }
  if (!rows.length) {
    if (!(await boardExists(cid))) throw new Error('Hirebridge HTTP 404 (not found): no such career center');
    return { jobs: [], meta: { companyName: null, logoUrl: null, capped: false } };
  }
  const jobs = groupRows(rows).map((g) => toJob(g, cid));
  return { jobs, meta: { companyName: clean(rows[0].companyname), logoUrl: null, capped } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, jobUrl, parseListings, groupRows, parsePay, isoDate, placeOf, fetchTimeoutMs };
