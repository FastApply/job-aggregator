'use strict';
// Apploi adapter (US healthcare and senior-care hiring). Every employer ("brand") is a path on one host:
// https://apply-jobs.apploi.com/jobs/{slug}; slug = the brand.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://apply-jobs.apploi.com/jobs/{slug}?page=N -> job cards:
//     <a href="/job/{id}/{slug}/{title-slug}?utm_source=company_profile_page"> <div data-testid="job-card">
//       <h3>{title}</h3> <span>{City, State}</span> | <span>{Full Time}</span> | <span>Posted 2 weeks ago</span>
//     Pages are read until one adds no new posting.
//   GET https://apply-jobs.apploi.com/job/{id} -> a JobPosting JSON-LD (title, description, datePosted,
//     employmentType, jobLocation, hiringOrganization.name, baseSalary on some).
// A posting link without the brand (/job/{id}) cannot name its board; the posting page links to it
// (href="/jobs/{slug}"), which brandOf() reads.
// An unknown brand answers 404.
// A board costs one request a page plus one per posting not yet described.
const { client, mustBeOk, str, plain, ldJobPosting, ldFields, withDetails } = require('./board-kit');
const { stopIfAborted } = require('./stored-state');

const request = client('Apploi', Number(process.env.APPLOI_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const HOST = 'https://apply-jobs.apploi.com';
const MAX_PAGES = 40;

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?apply-jobs\.apploi\.com\/(?:jobs\/([^/?#]+)|job\/\d+\/([^/?#]+)\/)/i);
  if (m) s = m[1] || m[2];
  else if (/[/:?]/.test(s)) s = '';
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(s)) throw new Error(`Apploi HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/jobs/${slugOf(slug)}`;

/** One page of a brand's jobs -> rows [{id, title, location, type}], or null when it is not a brand page. */
function parseBoard(html) {
  const h = str(html);
  if (!/data-testid="job-card"|apploi/i.test(h)) return null;
  const rows = [];
  const seen = new Set();
  for (const m of h.matchAll(/<a\b[^>]*href="\/job\/(\d+)\/[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
    if (seen.has(m[1]) || !/data-testid="job-card"/.test(m[2])) continue;
    seen.add(m[1]);
    const spans = [...m[2].matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/g)].map((s) => plain(s[1])).filter((s) => s && s !== '|' && !/^view\b/i.test(s));
    const facts = spans.filter((s) => !/^posted\b/i.test(s));
    rows.push({ id: m[1], title: plain((m[2].match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/) || [])[1]), location: facts[0] || null, type: facts[1] || null });
  }
  return { rows };
}

function toJob(row, slug, ld = null) {
  const f = ldFields(ld);
  return {
    external_id: `apploi_${row.id}`,
    title: row.title || f.title || '',
    department: null,
    location: f.location || row.location || null,
    workplace_type: f.workplace_type || null,
    employment_type: row.type || f.employment_type || null,
    salary_min: f.salary_min || null, salary_max: f.salary_max || null, salary_currency: f.salary_currency || null, salary_interval: f.salary_interval || null,
    description: f.description || null,
    url: `${HOST}/job/${row.id}`,
    posted_at: f.posted_at || null,
    raw_data: { job_id: Number(row.id), slug },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let capped = false;
  for (let page = 1; ; page++) {
    stopIfAborted(opts, 'Apploi');
    if (page > MAX_PAGES) { capped = true; break; }
    const r = await request(`${HOST}/jobs/${slug}${page > 1 ? `?page=${page}` : ''}`);
    if (page === 1) mustBeOk('Apploi', r, `brand page "${slug}"`);
    else if (r.status !== 200) break;
    const board = parseBoard(r.text);
    if (!board) { if (page === 1) throw new Error('Apploi unexpected page (retry)'); break; }
    const fresh = board.rows.filter((x) => !seen.has(x.id));
    if (!fresh.length) break;
    for (const x of fresh) { seen.add(x.id); rows.push(x); }
  }
  let company = null;
  const jobs = await withDetails('Apploi', rows, opts, {
    keyOf: (row) => `apploi_${row.id}`,
    detail: async (row) => {
      const d = await request(`${HOST}/job/${row.id}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      const ld = d.status === 200 ? ldJobPosting(d.text) : null;
      if (ld && !company) company = ldFields(ld).company;
      return ld;
    },
    toJob: (row, ld) => toJob(row, slug, ld),
  });
  return { jobs, meta: { companyName: company, capped } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/apply-jobs\.apploi\.com\/job\/(\d+)/i);
  if (!m) return 'SKIP';
  const r = await request(`${HOST}/job/${m[1]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Apploi HTTP ${r.status} (retry)`);
  return ldFields(ldJobPosting(r.text)).description || 'SKIP';
}

/** The brand a posting belongs to, read from its page, or null when the posting is gone. */
async function brandOf(postingId) {
  if (!/^\d{1,12}$/.test(str(postingId))) return null;
  const r = await request(`${HOST}/job/${postingId}`);
  if (r.status === 404 || r.status === 410) return null;
  if (r.status !== 200) throw new Error(`Apploi HTTP ${r.status} on the posting (retry)`);
  const brand = (r.text.match(/href="\/jobs\/([a-z0-9][a-z0-9_-]{0,80})["?#]/i) || [])[1];
  return brand ? brand.toLowerCase() : null;
}

module.exports = { fetchJobs, brandOf, fetchDescription, toJob, slugOf, careerUrl, parseBoard, fetchTimeoutMs, wantsStoredState: true };
