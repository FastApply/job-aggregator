// HiringThing adapter — every employer board is its own subdomain: https://{slug}.hiringthing.com/.
// slug = the subdomain. HiringThing is also sold white-label (the same app on a reseller's domain:
// {name}.prismhr-hire.com, .rippling-ats.com, .gnahiring.com, .verahr-hiring.com, .alphastaff-hiring.com,
// .oasisrecruit.com, .primepay-recruit.com, .skoolspotrecruit.com ...); for those the slug is the whole
// host ("bluestarpartners.rippling-ats.com"). Postings live at /job/{id}/{title-slug}; ids are one
// number space across every domain.
//
// Read 2026-12-08 with plain GETs (no key):
//   GET /             -> HTML, every posting on one page (156 of 156 on bluestarpartners.rippling-ats.com):
//       <div class="job-container" data-job-id="{id}"> with <h2>title</h2>, <div class="job-location">,
//       a JobSalary react blob ({minSalary:{amount,currency}, maxSalary, payFrequency}) and the
//       /job/{id}/{slug} link; plus one JobFiltersContainer blob: {categories:{name:[ids]},
//       remotePositions:[ids], nonRemotePositions:[ids], titles:[{id,title}]}. An empty board has the
//       blob with titles: []. An unknown subdomain 302s to http://www.{domain}/.
//   GET /api/rss.xml  -> RSS, every posting in one answer (156 of 156, 1.5 MB): <title>, <link>,
//       <location>, <category>, <description> (a cut abstract) and <media:description> (CDATA, the full
//       HTML text). No dates, no pay. Open on every board tried.
//   GET /job/{id}/{slug} -> HTML with a JobPosting JSON-LD (datePosted, description, address) and an
//       ApplyButtonGroup react blob holding the job: jobObj.table {id, company_name, title,
//       html_description, posted_at, location, remote, min_salary, max_salary, pay_frequency,
//       job_code, category}. Read only for posted_at, which nothing else carries.
//   /api/v1/jobs.json answers 401 (needs the employer's API key); /jobs.rss, /jobs.xml, /jobs.json are 404.
// So a board costs two requests for everything but the posting date, plus one per job for the date
// (capped at MAX_DETAILS; HIRINGTHING_MAX_DETAILS=0 turns it off).
const { decodeEntities } = require('./html-entities');

const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Posting pages read per board for posted_at; past that a job is whole but for its date.
const MAX_DETAILS = Number(process.env.HIRINGTHING_MAX_DETAILS || 200);
const MIN_GAP_MS = Number(process.env.HIRINGTHING_GAP_MS || 600);
const fetchTimeoutMs = 15 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board (white-label ones too) is the same HiringThing app.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// HiringThing's own hosts, never an employer board ("careers" is: it is HiringThing's own board).
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'admin', 'help', 'blog', 'support', 'docs', 'status']);

/** A bare subdomain, a white-label host, or a board/job URL -> the slug. */
function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?(?:[/?#]|$)/);
  if (m) s = m[1];
  const own = s.match(/^([a-z0-9-]+)\.hiringthing\.com$/);
  if (own) s = own[1];
  const bare = /^[a-z0-9][a-z0-9-]{0,99}$/.test(s) && !VENDOR_HOSTS.has(s);
  // A white-label board: {name}.{reseller domain}, never the reseller's own www.
  const host = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+\.[a-z]{2,}$/.test(s) && !/(^|\.)hiringthing\.com$/.test(s) && !VENDOR_HOSTS.has(s.split('.')[0]);
  if (!bare && !host) throw new Error(`HiringThing HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => (slug.includes('.') ? `https://${slug}` : `https://${slug}.hiringthing.com`);
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;

// GET a page, without following redirects. Returns {status, body, location}.
async function getPage(url, accept = 'text/html') {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`HiringThing network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, body, location: res.headers.get('location') || null };
  }
}

// A board's page or feed; an unknown board 302s to the vendor's (or reseller's) www.
async function getBoardFile(slug, path, accept) {
  const r = await getPage(`${baseOf(slug)}${path}`, accept);
  if (r.status === 200) return r.body;
  if (r.status === 404 || r.status === 410) throw new Error('HiringThing HTTP 404 (not found)');
  if (r.status >= 300 && r.status < 400) {
    let host = '';
    try { host = new URL(r.location, baseOf(slug)).hostname.toLowerCase(); } catch { /* no location */ }
    const domain = baseOf(slug).replace(/^https:\/\/[^.]+\./, '');
    if (host === domain || host === `www.${domain}`) throw new Error(`HiringThing HTTP 404 (not found): board redirects to ${host}`);
    throw new Error(`HiringThing HTTP ${r.status} redirect to ${host || 'nowhere'} (retry)`);
  }
  throw new Error(`HiringThing HTTP ${r.status} (retry)`);
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// The props of the first react component of this class on the page, or null.
function reactProps(html, component) {
  const m = html.match(new RegExp(`data-react-class="HiringThing\\.Components\\.${component}"\\s+data-react-props="([^"]*)"`));
  if (!m) return null;
  try { return JSON.parse(decodeEntities(m[1])); } catch { return null; }
}

const INTERVAL = { annually: 'year', yearly: 'year', hourly: 'hour', monthly: 'month', weekly: 'week', daily: 'day' };
const amount = (v) => (v && Number.isFinite(Number(v.amount)) && Number(v.amount) > 0 ? Number(v.amount) : null);

/** {minSalary|min_salary: {amount, currency}, maxSalary|max_salary, payFrequency|pay_frequency} -> pay, or null. */
function parseSalary(p) {
  if (!p) return null;
  const lo = p.minSalary || p.min_salary;
  const hi = p.maxSalary || p.max_salary;
  const min = amount(lo) || amount(hi);
  const max = amount(hi) || amount(lo);
  if (!min && !max) return null;
  return { min, max, currency: (lo && lo.currency) || (hi && hi.currency) || null, interval: INTERVAL[String(p.payFrequency || p.pay_frequency || '').toLowerCase()] || null };
}

const isBoardPage = (html) => /data-react-class="HiringThing\.Components\.JobFiltersContainer"/.test(html);

/**
 * The board page: {rows: [{id, path, title, location, salary, remote, category}], companyName, logoUrl},
 * rows in page order.
 */
function parseBoard(html) {
  const filters = reactProps(html, 'JobFiltersContainer') || {};
  const remote = new Set((filters.remotePositions || []).map(String));
  const onsite = new Set((filters.nonRemotePositions || []).map(String));
  const category = new Map();
  for (const [name, ids] of Object.entries(filters.categories || {})) for (const id of Array.isArray(ids) ? ids : []) category.set(String(id), name);
  const rows = [];
  const seen = new Set();
  const parts = html.split(/<div class="job-container"(?=[^>]*data-job-id=")/).slice(1);
  for (const part of parts) {
    const id = (part.match(/^[^>]*data-job-id="(\d+)"/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let salary = null;
    const sal = part.match(/data-react-class="HiringThing\.Components\.JobSalary"\s+data-react-props="([^"]*)"/);
    if (sal) { try { salary = parseSalary(JSON.parse(decodeEntities(sal[1]))); } catch { /* unreadable pay is no pay */ } }
    rows.push({
      id,
      path: (part.match(new RegExp(`href="(/job/${id}(?:/[^"?#]*)?)`)) || [])[1] || `/job/${id}`,
      title: text((part.match(/<h2[^>]*>([\s\S]*?)<\/h2>/) || [])[1]),
      location: text((part.match(/<div class="job-location">([\s\S]*?)<\/div>/) || [])[1]) || null,
      salary,
      remote: remote.has(id) ? true : onsite.has(id) ? false : null,
      category: category.get(id) || null,
    });
  }
  const title = text((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/\s+Career Opportunities$/i, '');
  const logo = (html.match(/<div class="company-logo">[\s\S]{0,400}?<img[^>]*src="([^"]+)"/) || [])[1];
  return { rows, companyName: title || null, logoUrl: logo ? decodeEntities(logo) : null };
}

const isFeed = (xml) => /<rss\b[\s\S]*<channel>/.test(xml);

/** The RSS feed: Map id -> {title, url, location, category, description (full HTML)}. */
function parseFeed(xml) {
  const out = new Map();
  for (const item of xml.split('<item>').slice(1)) {
    const plain = item.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    const tag = (name) => { const m = plain.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? decodeEntities(m[1]).trim() : ''; };
    const url = tag('link');
    const id = (url.match(/\/job\/(\d+)(?:[/?#]|$)/) || [])[1];
    if (!id || out.has(id)) continue;
    const body = (item.match(/<media:description[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>/) || [])[1];
    out.set(id, { title: tag('title'), url, location: tag('location') || null, category: tag('category') || null, description: (body || '').trim() || null });
  }
  return out;
}

/** The job object a posting page carries (ApplyButtonGroup's jobObj.table), or null. */
function parseJobPage(html) {
  const p = reactProps(html, 'ApplyButtonGroup');
  const job = p && p.jobObj && (p.jobObj.table || p.jobObj);
  return job && job.id ? job : null;
}

/**
 * A board row with its feed item (and its posting page's job object, when that was read) as a job.
 * @param {object} row a parseBoard() row, or a bare {id} when only the feed knows the posting
 * @param {object|null} item the parseFeed() entry
 * @param {object|null} detail parseJobPage() of the posting page
 */
function toJob(row, slug, item = null, detail = null) {
  item = item || {};
  const d = detail || {};
  const salary = row.salary || parseSalary(d);
  const remote = row.remote === true || d.remote === true;
  const location = row.location || item.location || (typeof d.location === 'string' && d.location.trim()) || null;
  return {
    external_id: `hiringthing_${row.id}`,
    title: row.title || item.title || String(d.title || '').trim(),
    department: item.category || row.category || (typeof d.category === 'string' && d.category.trim()) || null,
    location,
    workplace_type: remote ? 'remote' : null,
    employment_type: null,
    salary_min: salary ? salary.min : null,
    salary_max: salary ? salary.max : null,
    salary_currency: salary ? salary.currency : null,
    salary_interval: salary ? salary.interval : null,
    description: item.description || (typeof d.html_description === 'string' && d.html_description.trim()) || null,
    url: `${baseOf(slug)}${row.path || `/job/${row.id}`}`,
    posted_at: d.posted_at || null,
    raw_data: { id: row.id, slug, job_code: d.job_code || null, company_id: d.company_id || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const html = await getBoardFile(slug, '/', 'text/html');
  if (!isBoardPage(html)) throw new Error('HiringThing unexpected page (retry)');
  const board = parseBoard(html);
  const xml = await getBoardFile(slug, '/api/rss.xml', 'application/rss+xml, application/xml');
  if (!isFeed(xml)) throw new Error('HiringThing unexpected feed (retry)');
  const feed = parseFeed(xml);
  // The page and the feed list the same postings; one that only the feed has is still a posting.
  const rows = board.rows.slice();
  const known = new Set(rows.map((r) => r.id));
  for (const [id, item] of feed) {
    if (!known.has(id)) rows.push({ id, path: item.url.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, ''), title: item.title, location: item.location, salary: null, remote: null, category: null });
  }
  // A posting already stored with text needs no page: it is read for the date alone, and the stored date is kept.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'HiringThing');
    let detail = null;
    if (!described.has(`hiringthing_${rows[i].id}`) && read++ < MAX_DETAILS) {
      const r = await getPage(`${baseOf(slug)}${rows[i].path}`).catch(() => null);
      if (r && r.status === 200) detail = parseJobPage(r.body);
    }
    jobs.push(toJob(rows[i], slug, feed.get(rows[i].id), detail));
  }
  return { jobs, meta: { companyName: board.companyName, logoUrl: board.logoUrl, capped: false } };
}

/**
 * Full text of one posting, for the description backfill: its page through the shared queue.
 * Returns the HTML, or 'SKIP' when the posting is gone (404, 410, a redirect off it) or has no
 * body. A passing fault throws.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^(https:\/\/[a-z0-9.-]+\/job\/\d+(?:\/[^?#]*)?)/i);
  if (!m) return 'SKIP';
  const r = await getPage(m[1]);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`HiringThing HTTP ${r.status} (retry)`);
  const job = parseJobPage(r.body);
  // 'SKIP' retires the job, so a page without the job object is retried instead.
  if (!job) throw new Error('HiringThing unexpected page (retry)');
  const d = job && typeof job.html_description === 'string' ? job.html_description.trim() : '';
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, parseFeed, parseJobPage, parseSalary, isBoardPage, isFeed, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
