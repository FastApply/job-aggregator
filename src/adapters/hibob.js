// HiBob adapter — career sites at https://{tenant}.careers.hibob.com/ , posting /jobs/{uuid}.
// slug = the tenant subdomain (a vanity name like "onmo", or a generated one like "hibob-525684e4629849").
//
// The site is an Angular app with nothing in its HTML; it reads a JSON API on its own host. Every call
// the page makes carries one extra header, companyIdentifier: {tenant} (the bundle's interceptor appends
// the first label of the hostname). Without it the API answers 401 {"servlet":"jersey","message":
// "Unauthorized"}; with it, no key, cookie or token is needed. Read 2026-12-08 (hibob-525684e4629849,
// careers, onmo, carhartt-wip, join-us):
//   GET /api/job-ad      -> {jobAdDetails: [{id (uuid), title, department, employmentType, site, country,
//        language, description, responsibilities, requirements, benefits (HTML fragments, entity-escaped
//        text), sectionLabels {description, responsibilities, requirements, benefits, payTransparencySalary},
//        publishedAt (ISO), workspaceTypeId (remote / hybrid / on_site), payTransparencyMinSalary / MaxSalary /
//        SalaryCurrency / SalaryPayPeriod ("Annual", "Hourly") / SalaryAdditionalInfo (HTML),
//        hideLocationInformation, postingLocations [{city, region, country, showCity, showRegion}]}],
//        filterGroups, jobOpeningMetadata}
//        Every posting with its full text in one answer (102 on HiBob's own site, 830 KB); ?page= is ignored.
//   GET /api/career-site -> {companyName, isPublished, sections: [{type: "navbar", data: {logoImageUrl}}, ...]}
// So a board costs 2 requests. An unknown tenant answers 401 too (its / still serves the app shell), so a
// 401 with the header sent is read as "no such career site". /api/job-ad/{id} does not exist (404).
// `site` is the employer's own name for an office or a legal entity ("Onmo HQ", "XCL Intcomex S.A"), so
// the location is the posting locations when there are any, else the country.
// One company can have several tenants: hibob-525684e4629849, hibob-e013d08dd01044 and careers all
// serve HiBob's own 102 postings under the same uuids.
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const MIN_GAP_MS = Number(process.env.HIBOB_GAP_MS || 600);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every tenant is the same HiBob service, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// HiBob's own hosts under careers.hibob.com, never a tenant.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'stage', 'sandbox', 'dev']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.careers\.hibob\.com(?:[:/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`HiBob HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.careers.hibob.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;

async function getJson(slug, path) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(`${baseOf(slug)}${path}`, {
        headers: { 'user-agent': UA, accept: 'application/json', companyIdentifier: slug }, redirect: 'manual', signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new Error(`HiBob network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    // The API answers 401 for a tenant it does not know (the header is what names the tenant).
    if (res.status === 401 || res.status === 404) throw new Error(`HiBob HTTP 404 (not found): no such career site (API answered ${res.status})`);
    if (res.status !== 200) throw new Error(`HiBob HTTP ${res.status} (retry)`);
    try { return await res.json(); } catch { throw new Error('HiBob unexpected answer (retry)'); }
  }
}

const text = (s) => decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

const WORKPLACE = { remote: 'remote', hybrid: 'hybrid', on_site: 'onsite', onsite: 'onsite' };
const INTERVAL = { annual: 'year', annually: 'year', yearly: 'year', monthly: 'month', weekly: 'week', daily: 'day', hourly: 'hour' };
const SECTIONS = ['description', 'responsibilities', 'requirements', 'benefits'];

/** The postings of a /api/job-ad answer, each once; throws (retry) when it is not one. */
function parseJobAds(json) {
  if (!json || !Array.isArray(json.jobAdDetails)) throw new Error('HiBob unexpected answer (retry)');
  const seen = new Set();
  const ads = [];
  for (const a of json.jobAdDetails) {
    const id = a && typeof a.id === 'string' ? a.id.trim() : '';
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    ads.push(a);
  }
  return ads;
}

/** "Sydney, NSW, Australia" from the posting locations (" / " between several), else the country. */
function adLocation(a) {
  if (a.hideLocationInformation === true) return null;
  const places = (Array.isArray(a.postingLocations) ? a.postingLocations : []).map((l) => {
    const parts = [l.showCity === false ? null : l.city, l.showRegion === false ? null : l.region, l.country];
    return [...new Set(parts.map((p) => text(p)).filter(Boolean))].join(', ');
  }).filter(Boolean);
  return [...new Set(places)].join(' / ') || text(a.country) || null;
}

/**
 * The posting text as the page lays it out: each filled section under its label, then the pay note.
 * A label that only repeats the job title is left out.
 */
function adDescription(a) {
  const labels = a.sectionLabels && typeof a.sectionLabels === 'object' ? a.sectionLabels : {};
  const title = text(a.title).toLowerCase();
  const parts = [];
  const add = (key, body) => {
    if (typeof body !== 'string' || !text(body)) return;
    const label = text(labels[key]);
    if (label && label.toLowerCase() !== title) parts.push(`<h3>${escapeHtml(label)}</h3>`);
    parts.push(body.trim());
  };
  for (const key of SECTIONS) add(key, a[key]);
  add('payTransparencySalary', a.payTransparencySalaryAdditionalInfo);
  return parts.length ? parts.join('\n') : null;
}

function toJob(a, slug) {
  const min = amount(a.payTransparencyMinSalary);
  const max = amount(a.payTransparencyMaxSalary);
  return {
    external_id: `hibob_${a.id}`,
    title: text(a.title),
    department: text(a.department) || null,
    location: adLocation(a),
    workplace_type: WORKPLACE[String(a.workspaceTypeId || '').toLowerCase()] || null,
    employment_type: text(a.employmentType) || null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? a.payTransparencySalaryCurrency || null : null,
    salary_interval: min || max ? INTERVAL[String(a.payTransparencySalaryPayPeriod || '').toLowerCase()] || null : null,
    description: adDescription(a),
    url: `${baseOf(slug)}/jobs/${a.id}`,
    posted_at: a.publishedAt || null,
    raw_data: { id: a.id, slug, site: text(a.site) || null, country: text(a.country) || null, language: a.language || null },
  };
}

/** {companyName, logoUrl} off a /api/career-site answer. */
function siteMeta(json) {
  const s = json && typeof json === 'object' ? json : {};
  const navbar = (Array.isArray(s.sections) ? s.sections : []).find((x) => x && x.type === 'navbar' && x.data);
  const logo = navbar && typeof navbar.data.logoImageUrl === 'string' && /^https:\/\//.test(navbar.data.logoImageUrl) ? navbar.data.logoImageUrl : null;
  return { companyName: text(s.companyName) || null, logoUrl: logo };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const ads = parseJobAds(await getJson(slug, '/api/job-ad'));
  // The name and logo are a nicety: a crawl does not fail for them.
  const meta = await getJson(slug, '/api/career-site').then(siteMeta).catch(() => null);
  const out = { jobs: ads.map((a) => toJob(a, slug)) };
  if (meta) out.meta = { ...meta, capped: false };
  return out;
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, parseJobAds, adLocation, adDescription, siteMeta, boardLogo: true };
