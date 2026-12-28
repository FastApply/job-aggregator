'use strict';
// gr8 People adapter (enterprise recruiting platform). An employer's careers site is a subdomain of
// workgr8.com or gr8people.com (carriernoam.workgr8.com, troweprice.gr8people.com) or the employer's own
// domain (careers.teradata.com). slug = the subdomain for workgr8.com, else the whole host.
//
// The site comes in two front ends (an older results table, a newer JavaScript one whose page holds no
// jobs). Both sit on the same data endpoint, so that is what is read. Read 2026-12-28, no login:
//   GET https://{host}/jobs -> sets a visitor cookie, "token". The data endpoint answers
//     UNAUTHENTICATED without it; the other cookies are not needed.
//   POST https://{host}/graphql with that cookie, {query, variables: {first, start}} ->
//     data.client.name (the employer) and data.searchJobs.results: totalCount and nodes, at most 100 a
//     request whatever `first` asks for. Each node: key (the id in the posting link), number (the
//     requisition), title, descriptionHTML, workplaceType (ON_SITE | HYBRID | REMOTE), postedOn,
//     positionType.name ("Full Time"), jobCategory.name, primaryPlace.name, the pay range fields, and
//     structuredDataJSON: the posting's JobPosting JSON-LD, which carries the location when the place
//     fields are empty.
//   A posting's page is https://{host}/jobs/{key}/{title-slug}; /jobs/{key} alone leads there.
// An unknown subdomain does not resolve or answers 404.
// The whole board is read every crawl, text included: one request per 100 postings.
const { client, mustBeOk, str, plain, htmlOrNull, isoOrNull, ldFields } = require('./board-kit');
const { normalizeSalaryInterval } = require('../utils/salary');
const { stopIfAborted } = require('./stored-state');

const request = client('gr8 People', Number(process.env.GR8PEOPLE_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = Number(process.env.GR8PEOPLE_MAX_PAGES || 300);
const VENDOR = /^(?:www|app|api|help|support|status|cdn|static|assets|mail|login|secure)\.(?:workgr8|gr8people)\.com$|^(?:workgr8|gr8people)\.com$/;

const QUERY = `query ($first: Int, $start: Int) {
  searchJobs: searchJobPostings(first: $first, start: $start) {
    results {
      totalCount
      nodes {
        key number title descriptionHTML workplaceType postedOn
        payRangeLow payRangeHigh payRangeType currencyCode structuredDataJSON
        positionType { name } jobCategory { name } primaryPlace { name } places { nodes { name } }
      }
    }
  }
  client: viewerClient { name }
}`;

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^https?:\/\/([^/?#:]+)/);
  if (m) s = m[1];
  s = s.replace(/[/?#].*$/, '').replace(/^([a-z0-9-]+)\.workgr8\.com$/, '$1');
  const host = s.includes('.') ? s : `${s}.workgr8.com`;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host) || VENDOR.test(host)) {
    throw new Error(`gr8 People HTTP 404 (not found): bad slug "${slug}"`);
  }
  return s;
}
const hostOf = (slug) => (slug.includes('.') ? slug : `${slug}.workgr8.com`);
const baseOf = (slug) => `https://${hostOf(slug)}`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/jobs`;

const WORKPLACE = { ON_SITE: 'onsite', ONSITE: 'onsite', HYBRID: 'hybrid', REMOTE: 'remote' };
const titleSlug = (t) => str(t).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const amount = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

function toJob(node, slug) {
  let ld = null;
  try { ld = typeof node.structuredDataJSON === 'string' ? JSON.parse(node.structuredDataJSON) : node.structuredDataJSON || null; } catch { /* no structured data */ }
  const f = ldFields(ld);
  const places = [...new Set([node.primaryPlace && node.primaryPlace.name, ...((node.places && node.places.nodes) || []).map((p) => p && p.name)].map((x) => str(x).trim()).filter(Boolean))];
  const min = amount(node.payRangeLow);
  const max = amount(node.payRangeHigh);
  const key = str(node.key);
  const tail = titleSlug(node.title);
  return {
    external_id: `gr8people_${slug}_${key}`,
    title: plain(node.title),
    department: (node.jobCategory && str(node.jobCategory.name).trim()) || null,
    location: places.join('; ') || f.location || null,
    workplace_type: WORKPLACE[str(node.workplaceType).toUpperCase()] || null,
    employment_type: (node.positionType && str(node.positionType.name).trim()) || null,
    salary_min: min || max, salary_max: max || min,
    salary_currency: min || max ? str(node.currencyCode).trim().toUpperCase() || null : null,
    salary_interval: min || max ? normalizeSalaryInterval(node.payRangeType) || null : null,
    description: htmlOrNull(node.descriptionHTML) || f.description || null,
    url: `${baseOf(slug)}/jobs/${key}${tail ? `/${tail}` : ''}`,
    posted_at: isoOrNull(node.postedOn) || f.posted_at || null,
    raw_data: { job_id: Number(key) || key, slug, requisition: node.number || null },
  };
}

/** The visitor cookie the data endpoint asks for. */
async function visitorCookie(slug) {
  const r = await request(`${baseOf(slug)}/jobs`);
  mustBeOk('gr8 People', r, `careers site "${slug}"`);
  const set = r.headers && typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
  const token = set.map((c) => c.split(';')[0]).find((c) => /^token=./.test(c));
  if (!token) throw new Error('gr8 People unexpected page (retry)');
  return token;
}

/** One page of the board: {company, total, nodes}. */
async function readPage(slug, cookie, start) {
  const r = await request(`${baseOf(slug)}/graphql`, {
    body: JSON.stringify({ query: QUERY, variables: { first: PAGE, start } }),
    headers: { 'content-type': 'application/json', cookie, origin: baseOf(slug), referer: `${baseOf(slug)}/jobs` },
    accept: 'application/json',
  });
  if (r.status !== 200) throw new Error(`gr8 People HTTP ${r.status} on the job list (retry)`);
  let d;
  try { d = JSON.parse(r.text); } catch { throw new Error('gr8 People unexpected page (retry)'); }
  const results = d && d.data && d.data.searchJobs && d.data.searchJobs.results;
  if (!results || !Array.isArray(results.nodes)) throw new Error('gr8 People unexpected page (retry)');
  return { company: (d.data.client && str(d.data.client.name).trim()) || null, total: Number(results.totalCount) || 0, nodes: results.nodes };
}

/** The employer's name and open-job count, without reading the board. */
async function boardInfo(rawSlug) {
  const slug = slugOf(rawSlug);
  const page = await readPage(slug, await visitorCookie(slug), 0);
  return { slug, company: page.company, total: page.total || page.nodes.length };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const cookie = await visitorCookie(slug);
  const jobs = [];
  const seen = new Set();
  let company = null;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    stopIfAborted(opts, 'gr8 People');
    const got = await readPage(slug, cookie, page * PAGE);
    if (page === 0) { company = got.company; total = got.total; }
    for (const node of got.nodes) {
      const key = str(node && node.key);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      jobs.push(toJob(node, slug));
    }
    if (got.nodes.length < PAGE || (page + 1) * PAGE >= total) break;
  }
  return { jobs, meta: { companyName: company, capped: total > jobs.length } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, boardInfo, fetchTimeoutMs, MAX_PAGES };
