const logger = require('../logger');

const MAX_PAGES = parseInt(process.env.WORKABLE_MAX_PAGES || '200'); // 10 jobs a page
// Workable (Cloudflare) blocks an IP that sends too much: on 2026-10-20 the VPS's IPv4 got a 429
// with Retry-After ~16 h on every apply.workable.com URL. The crawler had been sending ~2 requests a
// second around the clock (a list + a widget call per company, re-crawled hourly, and an instant
// retry after each 429). So: at least WORKABLE_MIN_GAP_MS between any two requests from this process
// (~8,600 a day at 10 s — about one pass of the ~10k boards a day), and a block is waited out.
// Even at 4 s the IPv4 block kept renewing for 6 days, hence the slower default and IPv6 below.
const MIN_GAP_MS = parseInt(process.env.WORKABLE_MIN_GAP_MS || '10000');
const MAX_BLOCK_WAIT_MS = parseInt(process.env.WORKABLE_MAX_BLOCK_WAIT_MS || '3600000');
const DEFAULT_BLOCK_WAIT_MS = parseInt(process.env.WORKABLE_BLOCK_WAIT_MS || '300000');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Which IP family Workable requests use. The VPS's IPv4 is blocked; the containers also have IPv6
// (Coolify's network is dual-stack, NAT66), but Node prefers IPv4 when both resolve. 6 = force IPv6,
// 4 = force IPv4, anything else = Node's default.
const IP_FAMILY = parseInt(process.env.WORKABLE_IP_FAMILY || '6', 10);
let dispatcher;
try {
  if (IP_FAMILY === 4 || IP_FAMILY === 6) dispatcher = new (require('undici').Agent)({ connect: { family: IP_FAMILY } });
} catch { /* undici absent → Node's default */ }
const withFamily = (opts) => (dispatcher ? { ...opts, dispatcher } : opts);

let nextSlot = 0;
let blockedUntil = 0;
async function paced(fn) {
  const now = Date.now();
  const at = Math.max(now, nextSlot, blockedUntil);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
  return fn();
}

// The crawler calls this before starting a company's timed fetch, so waiting out a block is not
// counted against the fetch timeout (and doesn't turn every claimed company into a timeout).
async function waitUntilReady() {
  const ms = blockedUntil - Date.now();
  if (ms > 0) await sleep(ms);
}
// Paging is paced, so a big board needs longer than the crawler's default fetch timeout
// (392 jobs = 40 pages = ~160 s at 4 s a request).
const fetchTimeoutMs = MAX_PAGES * MIN_GAP_MS + 60000;

// How long a 429/403 asks us to stay away: its Retry-After (seconds), else a default; capped so the
// crawler still probes once an hour and notices when the block lifts.
function blockWaitMs(res) {
  const ra = parseInt(res.headers && res.headers.get ? res.headers.get('retry-after') : '', 10);
  const ms = Number.isFinite(ra) && ra > 0 ? ra * 1000 : DEFAULT_BLOCK_WAIT_MS;
  return Math.min(ms, MAX_BLOCK_WAIT_MS);
}

// The v3 list returns 10 jobs a page and a `nextPage` token; the token goes back as `{ token }`.
// Reading only the first page silently dropped every job past the tenth.
async function fetchListings(clientname, fetchImpl = fetch) {
  const listings = [];
  let token = null;
  let capped = false;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) { capped = true; break; }
    const res = await paced(() => fetchImpl(
      `https://apply.workable.com/api/v3/accounts/${encodeURIComponent(clientname)}/jobs`,
      withFamily({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(token ? { token } : {}),
        signal: AbortSignal.timeout(15000),
      })
    ));
    // A block: no request leaves this process until it lifts (every later call waits in paced()).
    // The error stays transient, so the company is retried and its jobs are untouched.
    if (res.status === 429 || res.status === 403) {
      const wait = blockWaitMs(res);
      blockedUntil = Date.now() + wait;
      throw new Error(`Workable rate limited (${res.status}), pausing ${Math.round(wait / 60000)} min — will retry next cycle`);
    }
    if (!res.ok) throw new Error(`Workable HTTP ${res.status}`);
    const data = await res.json();
    const seen = new Set(listings.map((l) => l.shortcode));
    for (const l of data.results || []) if (!seen.has(l.shortcode)) listings.push(l);
    token = data.nextPage;
    if (!token || !(data.results || []).length) break;
  }
  return { listings, capped };
}

// Which list the crawl reads: 'widget' (default) or 'v3'. On 2026-12-17 the v3 list (POST
// /api/v3/accounts/<x>/jobs) answered 429 from both of the VPS's addresses while the widget list
// (GET /api/v1/widget/accounts/<x>?details=true) answered 200 from the same addresses. The crawl was
// reaching ~130 of 17,300 active boards a day, each 429 holding every request for an hour. The widget
// gives every posting with its full text in ONE request (v3: 10 a page, no text).
const LIST = (process.env.WORKABLE_LIST || 'widget').toLowerCase();

async function fetchWidget(clientname, fetchImpl = fetch) {
  const res = await paced(() => fetchImpl(
    `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(clientname)}?details=true`,
    withFamily({ headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) })
  ));
  if (res.status === 429 || res.status === 403) {
    const wait = blockWaitMs(res);
    blockedUntil = Date.now() + wait;
    throw new Error(`Workable rate limited (${res.status}), pausing ${Math.round(wait / 60000)} min — will retry next cycle`);
  }
  if (!res.ok) throw new Error(`Workable HTTP ${res.status}`);
  const data = await res.json();
  return { name: data.name || null, jobs: Array.isArray(data.jobs) ? data.jobs : [] };
}

const EMPLOYMENT = { full: 'Full-time', part: 'Part-time' };

// A widget posting -> our job. external_id and url keep the v3 shape, so stored rows match.
function widgetJob(clientname, j, describedIds) {
  const loc = (Array.isArray(j.locations) && j.locations.find((l) => l && !l.hidden)) || {};
  const city = loc.city || j.city || null;
  const region = loc.region || j.state || null;
  const country = loc.country || j.country || null;
  const id = `workable_${j.shortcode}`;
  return {
    external_id: id,
    title: j.title,
    department: j.department || null,
    location: [city, region, country].filter(Boolean).join(', ') || 'Remote',
    workplace_type: j.telecommuting ? 'Remote' : null,
    employment_type: j.employment_type || null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    // A posting already stored with text keeps it (no rewrite, no re-enrichment); a new one gets the
    // widget's full text, so the description backfill needs no per-job request for it.
    description: describedIds && describedIds.has(id) ? null : (j.description || null),
    url: `https://apply.workable.com/${encodeURIComponent(clientname)}/j/${j.shortcode}/`,
    posted_at: j.published_on || j.created_at || null,
    raw_data: j,
  };
}

async function fetchJobs(clientname, opts = {}) {
  if (LIST !== 'v3') {
    const { name, jobs } = await fetchWidget(clientname);
    const seen = new Set();
    const out = [];
    for (const j of jobs) {
      if (!j || !j.shortcode || seen.has(j.shortcode)) continue;
      seen.add(j.shortcode);
      out.push(widgetJob(clientname, j, opts.describedIds));
    }
    return { jobs: out, meta: { capped: false, companyName: name } };
  }
  // v3 API, paged — no detail calls during sync.
  // Descriptions come from the backfill task to avoid rate limiting
  const { listings, capped } = await fetchListings(clientname);

  const jobs = listings.map(listing => {
    const loc = listing.location || {};
    return {
      external_id: `workable_${listing.shortcode}`,
      title: listing.title,
      department: listing.department?.[0] || null,
      location: [loc.city, loc.region, loc.country].filter(Boolean).join(', ') || 'Remote',
      workplace_type: listing.remote ? 'Remote' : (listing.workplace || null),
      employment_type: EMPLOYMENT[listing.type] || listing.type || null,
      salary_min: null,
      salary_max: null,
      salary_currency: null,
      salary_interval: null,
      description: null,
      url: `https://apply.workable.com/${encodeURIComponent(clientname)}/j/${listing.shortcode}/`,
      posted_at: listing.published || null,
      raw_data: listing,
    };
  });

  // Name and logo are not fetched here: that doubled the requests per crawl, and the only caller
  // that uses them (sync.queue) asks fetchCompanyMeta separately.
  return { jobs, meta: { capped } };
}

async function fetchCompanyMeta(clientname) {
  // Try widget API first — returns S3 logo URL
  try {
    const res = await fetch(
      `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(clientname)}`,
      withFamily({ signal: AbortSignal.timeout(5000) })
    );
    if (res.ok) {
      const data = await res.json();
      if (data.logo) return { companyName: data.name || null, logoUrl: data.logo };
    }
  } catch {}

  // Fallback: scrape the careers page for workablehr S3 logo
  try {
    const res = await fetch(`https://apply.workable.com/${encodeURIComponent(clientname)}/`, withFamily({
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000),
    }));
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/https:\/\/workablehr\.s3[^"'\s]*logo[^"'\s]*/);
      if (match) return { companyName: null, logoUrl: match[0] };
    }
  } catch {}

  return null;
}

module.exports = {
  fetchJobs, fetchListings, fetchWidget, widgetJob, fetchCompanyMeta, waitUntilReady, fetchTimeoutMs,
  wantsStoredState: true,
  _reset: () => { nextSlot = 0; blockedUntil = 0; },
};
