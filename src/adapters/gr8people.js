'use strict';
// gr8 People adapter (enterprise recruiting platform). Employers on the shared host have their own
// subdomain: https://{slug}.workgr8.com/jobs; slug = the subdomain. Employers on their own domain
// (careers.teradata.com) run a newer JavaScript front end whose list is not in the page; they are not
// covered.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://{slug}.workgr8.com/jobs?page=N -> a results table, 15 rows a page, newest first:
//     <tr data-result="N"> <td title="{title}"><a href=".../jobs/{id}/{title-slug}">{title}</a></td>
//       <td title="{id}"> <td title="{category}"> <td title="{State, CC}"> ...
//     "1 - 15 of 4,425" states the count. The employer's name is the page title ("Search Careers at
//     {name}").
//   GET .../jobs/{id}/{title-slug} -> a JobPosting JSON-LD (title, description, datePosted, jobLocation,
//     hiringOrganization.name).
// An unknown subdomain does not resolve or answers 404.
// The page size cannot be raised, so a crawl reads at most MAX_PAGES pages (the newest 900 postings)
// and reports the board as capped beyond that. A board costs one request a page plus one per posting
// not yet described.
const { client, mustBeOk, str, plain, ldJobPosting, ldFields, withDetails } = require('./board-kit');
const { stopIfAborted } = require('./stored-state');

const request = client('gr8 People', Number(process.env.GR8PEOPLE_GAP_MS || 500));
const fetchTimeoutMs = 45 * 60 * 1000;
const MAX_PAGES = Number(process.env.GR8PEOPLE_MAX_PAGES || 60);
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'help', 'support', 'status', 'cdn', 'static', 'mail', 'login', 'secure']);

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.workgr8\.com(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`gr8 People HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const baseOf = (slug) => `https://${slug}.workgr8.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/jobs`;

/** One results page: {company, total, rows: [{id, path, title, category, location}]}, or null when it is not one. */
function parseBoard(html) {
  const h = str(html);
  if (!/search-results|data-result=/.test(h)) return null;
  const company = plain((h.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/^Search Careers at\s*/i, '') || null;
  const total = Number(((h.match(/\d+\s*-\s*\d+\s+of\s+([\d,]+)/) || [])[1] || '').replace(/,/g, '')) || 0;
  const rows = [];
  const seen = new Set();
  for (const tr of h.matchAll(/<tr\b[^>]*data-result=[^>]*>([\s\S]*?)<\/tr>/g)) {
    const a = tr[1].match(/<a\b[^>]*href="https?:\/\/[^/"]+(\/jobs\/(\d+)\/[^"?#]*)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    if (!a || seen.has(a[2])) continue;
    seen.add(a[2]);
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => plain(m[1]));
    // title, id, then the employer's own columns: the last non-empty one that is not the id is the place.
    const rest = cells.slice(1).filter((c) => c && c !== a[2]);
    rows.push({ id: a[2], path: a[1], title: plain(a[3]), category: rest.length > 1 ? rest[0] : null, location: rest.length ? rest[rest.length - 1] : null });
  }
  return { company, total, rows };
}

function toJob(row, slug, ld = null) {
  const f = ldFields(ld);
  return {
    external_id: `gr8people_${slug}_${row.id}`,
    title: row.title || f.title || '',
    department: row.category || null,
    location: f.location || row.location || null,
    workplace_type: f.workplace_type || null,
    employment_type: f.employment_type || null,
    salary_min: f.salary_min || null, salary_max: f.salary_max || null, salary_currency: f.salary_currency || null, salary_interval: f.salary_interval || null,
    description: f.description || null,
    url: `${baseOf(slug)}${row.path}`,
    posted_at: f.posted_at || null,
    raw_data: { job_id: Number(row.id), slug, requisition: (ld && ld.identifier && (ld.identifier.value || ld.identifier)) || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let company = null;
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    stopIfAborted(opts, 'gr8 People');
    const r = await request(`${baseOf(slug)}/jobs${page > 1 ? `?page=${page}` : ''}`);
    if (page === 1) mustBeOk('gr8 People', r, `careers site "${slug}"`);
    else if (r.status !== 200) throw new Error(`gr8 People HTTP ${r.status} on page ${page} (retry)`);
    const board = parseBoard(r.text);
    if (!board) { if (page === 1) throw new Error('gr8 People unexpected page (retry)'); break; }
    if (page === 1) { company = board.company; total = board.total; }
    const fresh = board.rows.filter((x) => !seen.has(x.id));
    for (const x of fresh) { seen.add(x.id); rows.push(x); }
    if (!fresh.length || (total && rows.length >= total)) break;
  }
  const jobs = await withDetails('gr8 People', rows, opts, {
    keyOf: (row) => `gr8people_${slug}_${row.id}`,
    detail: async (row) => {
      const d = await request(`${baseOf(slug)}${row.path}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      return d.status === 200 ? ldJobPosting(d.text) : null;
    },
    toJob: (row, ld) => toJob(row, slug, ld),
  });
  return { jobs, meta: { companyName: company, capped: total > rows.length } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/([a-z0-9-]+)\.workgr8\.com(\/jobs\/\d+[^?#]*)/i);
  if (!m) return 'SKIP';
  const r = await request(`${baseOf(m[1].toLowerCase())}${m[2].replace(/\/apply\/?$/, '')}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`gr8 People HTTP ${r.status} (retry)`);
  return ldFields(ldJobPosting(r.text)).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, fetchTimeoutMs, MAX_PAGES, wantsStoredState: true };
