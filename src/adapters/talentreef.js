// TalentReef (Mitratech; jobappnetwork.com) adapter — hourly-hiring career pages, mostly restaurant
// franchisees. slug = the numeric client id ("19527"): https://apply.jobappnetwork.com/clients/{clientId}.
// A posting lives at https://apply.jobappnetwork.com/clients/{clientId}/posting/{jobId}/en.
// A vanity career page (https://apply.jobappnetwork.com/sterling-restaurants/en) is a saved filter over
// one or more clients; fetchJobs takes its alias too and resolves it (see resolveAlias).
//
// apply.jobappnetwork.com is a React shell with nothing in its HTML. Its bundle (main.2bbbc426.js) reads
// these with no key, cookie or token; despite the "internal" in its name the host is public and is what
// every visitor's browser calls. Read 2026-12-08 (clients 19527, 22173, 12868, 13046, 11818, 21655, 13349):
//   POST https://prod-kong.internal.talentreef.com/apply/proxy-es/search-en-us/posting/_search
//        An Elasticsearch _search. The page's list body is
//        {from, size, _source: [...], query: {bool: {filter: [{terms: {"clientId.raw": [ids]}},
//         {terms: {"brand.raw": [names]}}, ...]}}, sort: [{"positionType.raw": {order: "asc"}}]}
//        and its posting page asks {query: {bool: {filter: [{term: {jobId}}, {term: {"clientId.raw"}}]}}}
//        with no _source, which returns the whole document.
//        -> {hits: {total, hits: [{_id, _source: {jobId, clientId, clientName, positionType, title,
//            description (HTML, the full text), category, department {name}, brand, brandId,
//            address {street1, city, stateOrProvince, postalCode, country}, location {id, name, number},
//            contractType (fullTime / partTime / temporarySeasonal), internalOrExternal (externalOnly /
//            internalOnly / internalWithExpiration), startDate, createdDate, endDate (YYYY-MM-DD),
//            pubCompensation (1 = pay is shown), minCompensation, maxCompensation, maxCompensationType
//            (hourly / annual), isSalaried, url (the legacy secure.jobappnetwork.com path), ...}}]}}
//        The whole document also names the recruiter and manager with their e-mail, so this adapter
//        always sends a _source list (the page's own, plus title, contractType, the two dates, the
//        compensation type and department) and never reads those. It adds a jobId tie-break to the
//        sort so paging is stable, and keeps to externalOnly postings as the page's "external" view does.
//        An unknown client id answers 200 with total 0, the same as a client with nothing open.
//        search-es-us and search-fr-ca hold the same postings (316 each for client 12868).
//   GET  https://prod-kong.internal.talentreef.com/clients/{clientId}/recruit/public/brands
//        -> [{id, name, deleted}]; [] for an unknown client. Read only when a search comes back empty,
//        to tell "no openings" (13349: 17 brands, 0 postings) from "no such client".
//   GET  https://prod-kong.internal.talentreef.com/apply/careerPages/alias/{alias}
//        -> [{clientId, clients [{legacyClientId, clientName}] | null, brands [names], locationIds,
//            jobCategories, title, url (the alias), locale}]; unknown alias -> 404 "... was not found".
//        sterling-restaurants -> clientId 12868, brands ["Moe's Southwest Grill"].
// So a board costs one request per 100 jobs (text included), plus one when it is empty or named by alias.
// A closed posting is gone from the search; its page then says "Posting not found".
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API = 'https://prod-kong.internal.talentreef.com';
const SEARCH = `${API}/apply/proxy-es/search-en-us/posting/_search`;
const SITE = 'https://apply.jobappnetwork.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 100; // 10,000 jobs, which is also Elasticsearch's from+size window
const MIN_GAP_MS = Number(process.env.TALENTREEF_GAP_MS || 600);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every client is the same TalentReef service, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// The app's own routes at the top level of apply.jobappnetwork.com, never a vanity alias.
const VENDOR_PATHS = new Set(['clients', 'demo', 'job-description-page', 'unsubscribe', 'static', 'icons', 'apply', 'manage']);

/**
 * The client id ("19527") from a bare id, a /clients/{id} page or posting URL; or the vanity alias
 * ("sterling-restaurants") from a bare alias or its page URL. fetchJobs resolves an alias itself.
 */
function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?apply\.jobappnetwork\.com\/([^?#]*)/i);
  if (m) {
    const parts = m[1].split('/').filter(Boolean);
    s = parts[0] && parts[0].toLowerCase() === 'clients' ? parts[1] || '' : parts[0] || '';
  }
  if (/^\d{1,9}$/.test(s)) return String(Number(s));
  if (/^[A-Za-z][A-Za-z0-9_-]{1,99}$/.test(s) && !VENDOR_PATHS.has(s.toLowerCase())) return s;
  throw new Error(`TalentReef HTTP 404 (not found): bad slug "${slug}"`);
}

const isClientId = (slug) => /^\d+$/.test(slug);
const careerUrl = (slug) => { const s = slugOf(slug); return isClientId(s) ? `${SITE}/clients/${s}` : `${SITE}/${s}`; };

// One API call. Returns {status, json}; json is null when the body is not JSON.
async function call(url, body) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { 'user-agent': UA, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new Error(`TalentReef network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  }
}

// Worded without "HTTP 400" on purpose: the crawler reads that as permanent, and a 400 from the
// search proxy is a passing fault (or this adapter's own mistake), not a missing board.
const passing = (what, status) => new Error(`TalentReef ${what} answered status ${status} (retry)`);

// The page's list fields, plus the ones its posting page shows. Never the recruiter or manager.
const SOURCE = ['positionType', 'title', 'category', 'department', 'socialRecruitingAttribute1', 'description', 'address', 'jobId', 'clientId',
  'clientName', 'brandId', 'brand', 'location', 'internalOrExternal', 'url', 'isSalaried', 'minCompensation', 'maxCompensation',
  'pubCompensation', 'maxCompensationType', 'contractType', 'startDate', 'createdDate'];

/**
 * The _search body for one page of a board.
 * @param {{clientIds: string[], brands?: string[], locationIds?: Array, categories?: string[]}} filter
 */
function searchBody(filter, from = 0, size = PAGE_SIZE) {
  const f = [{ terms: { 'clientId.raw': filter.clientIds.map(String) } }];
  if (filter.brands && filter.brands.length) f.push({ terms: { 'brand.raw': filter.brands } });
  if (filter.locationIds && filter.locationIds.length) f.push({ terms: { 'location.id': filter.locationIds } });
  if (filter.categories && filter.categories.length) f.push({ terms: { 'category.raw': filter.categories } });
  f.push({ terms: { internalOrExternal: ['externalOnly'] } });
  return { from, size, _source: SOURCE, query: { bool: { filter: f } }, sort: [{ 'positionType.raw': { order: 'asc' } }, { jobId: { order: 'asc' } }] };
}

/** {total, postings} off a _search answer; throws (retry) when it is not one. */
function parseSearch(json) {
  const h = json && json.hits;
  if (!h || !Array.isArray(h.hits) || json.timed_out === true) throw new Error('TalentReef unexpected search answer (retry)');
  const total = typeof h.total === 'object' && h.total ? Number(h.total.value) : Number(h.total);
  const postings = h.hits.map((x) => x && x._source).filter((s) => s && /^\d+$/.test(String(s.jobId)));
  return { total: Number.isFinite(total) ? total : postings.length, postings };
}

/** The board filter a vanity career page stands for, off a /careerPages/alias answer. */
function parseCareerPage(json) {
  const pages = Array.isArray(json) ? json.filter((p) => p && typeof p === 'object') : [];
  const page = pages.find((p) => p.locale === 'en') || pages[0];
  if (!page) throw new Error('TalentReef unexpected career page answer (retry)');
  const fromClients = (Array.isArray(page.clients) ? page.clients : []).map((c) => c && c.legacyClientId).filter((id) => /^\d+$/.test(String(id)));
  const clientIds = [...new Set((fromClients.length ? fromClients : [page.clientId]).filter((id) => /^\d+$/.test(String(id))).map(String))];
  if (!clientIds.length) throw new Error('TalentReef unexpected career page answer (retry)');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined && x !== '') : []);
  return { clientIds, brands: list(page.brands), locationIds: list(page.locationIds), categories: list(page.jobCategories), title: typeof page.title === 'string' ? page.title.trim() : null };
}

/** A vanity alias as a board filter: {clientIds, brands, locationIds, categories, title}. */
async function resolveAlias(alias) {
  const r = await call(`${API}/apply/careerPages/alias/${encodeURIComponent(alias)}`);
  if (r.status === 404) throw new Error('TalentReef HTTP 404 (not found): no such career page');
  if (r.status !== 200) throw passing('career page', r.status);
  return parseCareerPage(r.json);
}

const text = (s) => decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const CONTRACT = { fullTime: 'Full-time', partTime: 'Part-time', temporarySeasonal: 'Temporary / Seasonal' };
const CURRENCY = { US: 'USD', CA: 'CAD' };
const isoDate = (d) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d) && !Number.isNaN(Date.parse(d)) ? new Date(d).toISOString() : null);

/** One posting document (_source) as a job. */
function toJob(p) {
  const a = p.address || {};
  // The page shows pay only when the employer published it and both ends are set.
  const shown = Number(p.pubCompensation) === 1 && amount(p.minCompensation) && amount(p.maxCompensation);
  const location = [a.city, a.stateOrProvince, a.country].map((x) => text(x)).filter(Boolean).join(', ') || null;
  const description = typeof p.description === 'string' && text(p.description) ? p.description.trim() : null;
  return {
    external_id: `talentreef_${p.jobId}`,
    title: text(p.positionType) || text(p.title),
    department: text(p.category) || text(p.department && p.department.name) || null,
    location,
    workplace_type: null,
    employment_type: CONTRACT[p.contractType] || text(p.contractType) || null,
    salary_min: shown ? amount(p.minCompensation) : null,
    salary_max: shown ? amount(p.maxCompensation) : null,
    salary_currency: shown ? CURRENCY[String(a.country || '').toUpperCase()] || null : null,
    salary_interval: shown ? (p.maxCompensationType === 'annual' ? 'year' : 'hour') : null,
    description,
    url: `${SITE}/clients/${p.clientId}/posting/${p.jobId}/en`,
    posted_at: isoDate(p.startDate) || isoDate(p.createdDate),
    raw_data: {
      id: Number(p.jobId),
      client_id: Number(p.clientId),
      hiring_company: text(p.clientName) || null,
      brand: text(p.brand) || null,
      store: text(p.location && p.location.name) || null,
      store_number: text(p.location && p.location.number) || null,
      postal_code: text(a.postalCode) || null,
    },
  };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const filter = isClientId(slug) ? { clientIds: [slug] } : await resolveAlias(slug);

  const postings = [];
  const seen = new Set();
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await call(SEARCH, searchBody(filter, page * PAGE_SIZE));
    if (r.status !== 200) throw passing('search', r.status);
    const got = parseSearch(r.json);
    total = got.total;
    for (const p of got.postings) {
      const id = String(p.jobId);
      if (!seen.has(id)) { seen.add(id); postings.push(p); }
    }
    if (got.postings.length < PAGE_SIZE || postings.length >= total) break;
  }

  if (!postings.length && isClientId(slug)) {
    // The search cannot tell a client with nothing open from a client that does not exist.
    const r = await call(`${API}/clients/${slug}/recruit/public/brands`);
    if (r.status === 404 || (r.status === 200 && Array.isArray(r.json) && !r.json.length)) throw new Error('TalentReef HTTP 404 (not found): no such client');
    if (r.status !== 200 || !Array.isArray(r.json)) throw passing('client lookup', r.status);
  }

  const jobs = postings.map(toJob);
  // The hiring entity most postings name ("Legacy Restaurant Group, LLC"); a vanity page's own title otherwise.
  const names = new Map();
  for (const j of jobs) if (j.raw_data.hiring_company) names.set(j.raw_data.hiring_company, (names.get(j.raw_data.hiring_company) || 0) + 1);
  const companyName = [...names.entries()].sort((x, y) => y[1] - x[1]).map((x) => x[0])[0] || filter.title || null;
  return { jobs, meta: { companyName, logoUrl: null, capped: postings.length < total } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, searchBody, parseSearch, parseCareerPage, resolveAlias };
