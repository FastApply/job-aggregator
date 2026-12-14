// Cornerstone OnDemand (CSOD) adapter — career sites at
// https://{tenant}.csod.com/ux/ats/careersite/{siteId}/home?c={corp}; a posting lives at
// https://{tenant}.csod.com/ux/ats/careersite/{siteId}/home/requisition/{reqId}?c={corp}.
// slug = "{tenant}/{siteId}" ("utdgohcm/4"): the csod.com subdomain and the career-site number. One
// tenant can run several sites (louisiana/1 and louisiana/2), each its own board.
//
// The page is a script-rendered shell. Its HTML carries an inline `csod.context={...}` with the corp
// name, the culture, the regional API base (endpoints.cloud, "https://us.api.csod.com/") and a JWT for
// the anonymous visitor (user -3001, good for about 4 hours), which the page then sends as
// `Authorization: Bearer` on every call. Every visitor is handed one; no sign-in, cookie or key is
// involved. Read 2026-12-08 (utdgohcm/4 State of Utah, louisiana/1, louisiana/2, cornerstone/1, /2, /4):
//   GET  https://{tenant}.csod.com/ux/ats/careersite/{siteId}/home?c={tenant}
//        -> 200 HTML with csod.context. A site number the tenant does not have -> 302 /ui/error.
//        A tenant that does not exist has no DNS record at all (a network error, so it reads as retry).
//   POST {endpoints.cloud}rec-job-search/external/jobs      (Bearer)
//        body, as the page's buildSearchRequest makes it: {careerSiteId, careerSitePageId (same number),
//        pageNumber (from 1), pageSize, cultureId, cultureName, searchText: "", states: [],
//        countryCodes: [], cities: [], placeID: "", radius: null, postingsWithinDays: null,
//        customFieldCheckboxKeys: [], customFieldDropdowns: [], customFieldRadios: []}
//        -> {status: "Success", data: {totalCount, requisitions: [{requisitionId, displayJobTitle,
//            postingEffectiveDate ("12/7/2026" in en-US), postingExpirationDate, locations [{city, state,
//            country}], externalDescription (plain text, tags stripped)}], filters}}
//        pageSize 100 is honoured. Without the header: 401 "no Authorization header found".
//   GET  https://{tenant}.csod.com/Services/API/ATS/CareerSite/{siteId}/JobRequisitions/{reqId}?useMobileAd=false&cultureId={id}   (Bearer)
//        -> {data: [{items: [{fields: {id, reqId ("req3407"), title, location (the office's name),
//            ad (HTML, the full job advert the posting page shows), description (HTML, the short
//            external description; often just "See next page.")}}]}]}
//        The page also reads /services/x/job-requisition/v2/requisitions/{reqId}/jobDetails for the
//        address; the list already has the city, so this adapter does not.
// So a board costs 1 request for the page, one per 50 jobs, and one per job for its advert.
// The site has no employer name in its HTML or search answer, so meta.companyName is left null.
const { decodeEntities } = require('./html-entities');
const { describedSet, stopIfAborted } = require('./stored-state');
const { hasText } = require('../utils/job-text');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const PAGE_SIZE = 50;
const MAX_PAGES = 100; // 5,000 jobs
// Adverts read per board; past that a job keeps the list's plain-text description.
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.CSOD_GAP_MS || 600);
// The shared queue makes a big board slow (400 adverts at 600 ms = 4 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
// A visitor token is good for about 4 hours; one is kept per site for this long.
const TOKEN_TTL_MS = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every tenant is the same Cornerstone service, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Cornerstone's own hosts under csod.com, never a tenant.
const VENDOR_HOSTS = new Set(['www', 'api', 'help', 'support', 'docs', 'login', 'us', 'eu', 'uk', 'au', 'ca']);

/**
 * "{tenant}/{siteId}" from that same form or from a career-site or posting URL
 * (…/ux/ats/careersite/{siteId}/…, or the older …/ats/careersite/…?site={siteId}).
 */
function slugOf(slug) {
  const raw = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  let tenant = '';
  let site = '';
  const u = raw.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.csod\.com(?::\d+)?(\/[^#]*)?/);
  if (u) {
    tenant = u[1];
    const path = u[2] || '';
    site = (path.match(/\/careersite\/(\d+)(?:[/?]|$)/) || path.match(/[?&]site=(\d+)(?:&|$)/) || [])[1] || '';
  } else {
    const m = raw.match(/^([a-z0-9-]+)[/:](\d+)$/);
    if (m) { tenant = m[1]; site = m[2]; }
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant) || VENDOR_HOSTS.has(tenant) || !/^\d{1,6}$/.test(site)) {
    throw new Error(`CSOD HTTP 404 (not found): bad slug "${slug}" (want "{tenant}/{siteId}")`);
  }
  return `${tenant}/${Number(site)}`;
}

const parts = (slug) => { const [tenant, site] = slug.split('/'); return { tenant, site }; };
const baseOf = (tenant) => `https://${tenant}.csod.com`;
const homeUrl = (tenant, site, corp) => `${baseOf(tenant)}/ux/ats/careersite/${site}/home?c=${encodeURIComponent(corp || tenant)}`;
const careerUrl = (slug) => { const { tenant, site } = parts(slugOf(slug)); return homeUrl(tenant, site); };
const jobUrl = (tenant, site, reqId, corp) => `${baseOf(tenant)}/ux/ats/careersite/${site}/home/requisition/${reqId}?c=${encodeURIComponent(corp || tenant)}`;

// The {...} that starts at i, braces balanced outside of strings.
function objectAt(s, i) {
  let depth = 0;
  let inString = false;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (inString) {
      if (c === '\\') k++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return s.slice(i, k + 1);
  }
  return null;
}

/**
 * {token, corp, cultureId, cultureName, cloud} off the career-site HTML's inline csod.context,
 * or null when the page has none. cloud is the regional API base and is only ever a *.api.csod.com host.
 */
function parseContext(html) {
  const at = String(html || '').search(/csod\.context\s*=\s*\{/);
  if (at < 0) return null;
  const body = objectAt(html, html.indexOf('{', at));
  let c;
  try { c = JSON.parse(body); } catch { return null; }
  const cloud = c && c.endpoints && typeof c.endpoints.cloud === 'string' ? c.endpoints.cloud : '';
  if (!c || typeof c.token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(c.token)) return null;
  if (!/^https:\/\/[a-z0-9-]+\.api\.csod\.com\/$/.test(cloud)) return null;
  return {
    token: c.token,
    corp: typeof c.corp === 'string' && c.corp ? c.corp : null,
    cultureId: Number.isInteger(c.cultureID) ? c.cultureID : 1,
    cultureName: typeof c.cultureName === 'string' && c.cultureName ? c.cultureName : 'en-US',
    cloud,
  };
}

async function request(url, init) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`CSOD network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    return res;
  }
}

// Worded without "HTTP 400" / "HTTP 404" on purpose: the crawler reads those as permanent, and only
// the two cases openSite names are a missing board.
const passing = (what, status) => new Error(`CSOD ${what} answered status ${status} (retry)`);

const sessions = new Map(); // slug -> {ctx, at}

/** The visitor context of a career site: its page, read once and kept for TOKEN_TTL_MS. */
async function openSite(slug, fresh = false) {
  const kept = sessions.get(slug);
  if (!fresh && kept && Date.now() - kept.at < TOKEN_TTL_MS) return kept.ctx;
  const { tenant, site } = parts(slug);
  const res = await request(homeUrl(tenant, site), { headers: { 'user-agent': UA, accept: 'text/html' } });
  if (res.status === 404) throw new Error('CSOD HTTP 404 (not found)');
  if (res.status >= 300 && res.status < 400) {
    // A site number the tenant does not have sends the visitor to /ui/error.
    if (/\/ui\/error/i.test(res.headers.get('location') || '')) throw new Error('CSOD HTTP 404 (not found): no such career site');
    throw passing('career site (a redirect)', res.status);
  }
  if (res.status !== 200) throw passing('career site', res.status);
  const ctx = parseContext(await res.text());
  if (!ctx) throw new Error('CSOD unexpected page, no visitor context (retry)');
  sessions.set(slug, { ctx, at: Date.now() });
  return ctx;
}

async function api(url, ctx, body) {
  const res = await request(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'user-agent': UA, accept: 'application/json', authorization: `Bearer ${ctx.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  if (res.status === 200) { try { json = await res.json(); } catch { /* not JSON */ } }
  return { status: res.status, json };
}

/** The search body the page's buildSearchRequest makes, with no filters set. */
function searchBody(site, ctx, pageNumber, pageSize = PAGE_SIZE) {
  return {
    careerSiteId: Number(site), careerSitePageId: Number(site), pageNumber, pageSize, cultureId: ctx.cultureId, searchText: '', cultureName: ctx.cultureName,
    states: [], countryCodes: [], cities: [], placeID: '', radius: null, postingsWithinDays: null,
    customFieldCheckboxKeys: [], customFieldDropdowns: [], customFieldRadios: [],
  };
}

/** {total, rows} off a rec-job-search answer; throws (retry) when it is not one. */
function parseSearch(json) {
  const d = json && json.data;
  if (!d || !Array.isArray(d.requisitions)) throw new Error('CSOD unexpected search answer (retry)');
  const rows = d.requisitions.filter((r) => r && /^\d+$/.test(String(r.requisitionId)));
  return { total: Number.isFinite(Number(d.totalCount)) ? Number(d.totalCount) : rows.length, rows };
}

/** {ad, description, reqRef, office} off a CareerSite/JobRequisitions answer, or null. */
function parseAd(json) {
  const f = json && Array.isArray(json.data) && json.data[0] && Array.isArray(json.data[0].items) && json.data[0].items[0] && json.data[0].items[0].fields;
  if (!f || typeof f !== 'object') return null;
  const html = (v) => (typeof v === 'string' && text(v) ? v.trim() : null);
  return { ad: html(f.ad), description: html(f.description), reqRef: typeof f.reqId === 'string' ? f.reqId : null, office: text(f.location) || null };
}

const text = (s) => decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** "12/7/2026" (the en-US culture's date) as an ISO instant; null for anything else. */
function usDate(s, cultureName = 'en-US') {
  const m = /^en-US$/i.test(cultureName) ? String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/) : null;
  if (!m || Number(m[1]) > 12 || Number(m[2]) > 31) return null;
  return new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]))).toISOString();
}

function rowLocation(row) {
  const places = (Array.isArray(row.locations) ? row.locations : []).map((l) => [l.city, l.state, l.country].map((x) => text(x)).filter(Boolean).join(', ')).filter(Boolean);
  const out = [...new Set(places)];
  return out.length ? out.join(' / ') : null;
}

/**
 * A search row (and its advert, when it was read) as a job.
 * @param {object} row one requisition of the search answer
 * @param {{ad, description, reqRef, office}|null} ad parseAd's result
 * @param {{tenant, site, corp, cultureName}} board
 */
function toJob(row, ad, board) {
  const plain = text(row.externalDescription);
  // The list's plain text stands in only when it is real text: often it is a stub ("See next page.")
  // that, stored, would read as described and keep the advert from ever being read.
  const description = (ad && (ad.ad || ad.description)) || (plain && hasText(plain) && plain.length >= 200 ? `<p>${escapeHtml(plain)}</p>` : null);
  // Employers post home-based roles under a place whose city is "Remote" (cornerstone/2: "Remote, US").
  const remote = (Array.isArray(row.locations) ? row.locations : []).some((l) => /^remote$/i.test(text(l && l.city)));
  return {
    external_id: `csod_${board.tenant}_${row.requisitionId}`,
    title: text(row.displayJobTitle),
    department: null,
    location: rowLocation(row),
    workplace_type: remote ? 'remote' : null,
    employment_type: null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description,
    url: jobUrl(board.tenant, board.site, row.requisitionId, board.corp),
    posted_at: usDate(row.postingEffectiveDate, board.cultureName),
    raw_data: {
      id: Number(row.requisitionId),
      tenant: board.tenant,
      site: Number(board.site),
      req: (ad && ad.reqRef) || null,
      office: (ad && ad.office) || null,
      closes: usDate(row.postingExpirationDate, board.cultureName),
    },
  };
}

const adUrl = (tenant, site, reqId, cultureId) => `${baseOf(tenant)}/Services/API/ATS/CareerSite/${site}/JobRequisitions/${reqId}?useMobileAd=false&cultureId=${cultureId}`;

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const { tenant, site } = parts(slug);
  let ctx = await openSite(slug);
  const board = { tenant, site, corp: ctx.corp || tenant, cultureName: ctx.cultureName };

  const rows = [];
  const seen = new Set();
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    stopIfAborted(opts, 'CSOD');
    let r = await api(`${ctx.cloud}rec-job-search/external/jobs`, ctx, searchBody(site, ctx, page));
    if (r.status === 401) { // a kept token that ran out: take a new one once
      ctx = await openSite(slug, true);
      r = await api(`${ctx.cloud}rec-job-search/external/jobs`, ctx, searchBody(site, ctx, page));
    }
    if (r.status !== 200) throw passing('job search', r.status);
    const got = parseSearch(r.json);
    total = got.total;
    const fresh = got.rows.filter((x) => !seen.has(String(x.requisitionId)));
    for (const x of fresh) { seen.add(String(x.requisitionId)); rows.push(x); }
    if (!fresh.length || got.rows.length < PAGE_SIZE || rows.length >= total) break;
  }

  // A posting already stored with text is not read again; it comes back seen-only.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'CSOD');
    const key = `csod_${tenant}_${rows[i].requisitionId}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let ad = null;
    if (read++ < MAX_DETAILS) {
      const r = await api(adUrl(tenant, site, rows[i].requisitionId, ctx.cultureId), ctx).catch(() => null);
      if (r && r.status === 200) ad = parseAd(r.json);
    }
    jobs.push(toJob(rows[i], ad, board));
  }
  return { jobs, meta: { companyName: null, logoUrl: null, capped: rows.length < total } };
}

/**
 * Full text of one posting, for the description backfill: its advert through the shared queue,
 * with the site's visitor token. Returns the HTML, or 'SKIP' when the posting is gone or has no
 * body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9-]+)\.csod\.com\/ux\/ats\/careersite\/(\d+)\/home\/requisition\/(\d+)(?:[/?#]|$)/i);
  if (!m || VENDOR_HOSTS.has(m[1].toLowerCase())) return 'SKIP';
  const tenant = m[1].toLowerCase();
  const slug = `${tenant}/${Number(m[2])}`;
  let ctx = await openSite(slug);
  let r = await api(adUrl(tenant, Number(m[2]), m[3], ctx.cultureId), ctx);
  if (r.status === 401) { ctx = await openSite(slug, true); r = await api(adUrl(tenant, Number(m[2]), m[3], ctx.cultureId), ctx); }
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw passing('advert', r.status);
  const ad = parseAd(r.json);
  // A closed or unknown requisition answers data: [] and is gone ('SKIP' retires the job); an
  // answer that is not this shape at all is retried instead.
  if (!ad) {
    if (r.json && Array.isArray(r.json.data)) return 'SKIP';
    throw new Error('CSOD unexpected advert answer (retry)');
  }
  const d = ad.ad || ad.description;
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseContext, searchBody, parseSearch, parseAd, rowLocation, usDate, fetchTimeoutMs, wantsStoredState: true };
