'use strict';
// GeekHunter adapter (Brazilian tech hiring marketplace). Every employer's jobs are a path on one host:
// https://www.geekhunter.com/pt/{slug}/jobs; slug = the company path.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://www.geekhunter.com/pt/{slug}/jobs -> links to each posting, /pt/{slug}/jobs/{job-slug}.
//   GET .../pt/{slug}/jobs/{job-slug} -> a JobPosting JSON-LD (title, description, datePosted,
//     employmentType, jobLocation, baseSalary on some, hiringOrganization {name, logo}).
// An unknown company answers 404.
// A board costs one request plus one per posting not yet described.
const { client, mustBeOk, str, ldJobPosting, ldFields, withDetails } = require('./board-kit');

const request = client('GeekHunter', Number(process.env.GEEKHUNTER_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const HOST = 'https://www.geekhunter.com';
const RESERVED = new Set(['vagas', 'jobs', 'empresas', 'companies', 'blog', 'login', 'signup', 'candidates', 'candidatos', 'api', 'sobre', 'about']);

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?geekhunter\.com(?:\.br)?\/(?:pt|en|es)\/([^/?#]+)\/jobs(?:[/?#]|$)/i);
  if (m) s = m[1];
  else if (/[/:?]/.test(s)) s = '';
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(s) || RESERVED.has(s)) throw new Error(`GeekHunter HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/pt/${slugOf(slug)}/jobs`;

/** The company's jobs page -> rows [{slug}] in page order, or null when it is not one. */
function parseBoard(html, slug) {
  const h = str(html);
  if (!/geekhunter/i.test(h)) return null;
  const rows = [];
  const seen = new Set();
  const re = new RegExp(`/pt/${slug}/jobs/([a-z0-9][a-z0-9_-]*)`, 'gi');
  for (const m of h.matchAll(re)) {
    const id = m[1].toLowerCase();
    if (seen.has(id) || /^(?:opengraph|twitter)-image/.test(id)) continue; // the page's share images live under the same path
    seen.add(id);
    rows.push({ id });
  }
  return { rows };
}

function toJob(row, slug, ld = null) {
  const f = ldFields(ld);
  return {
    external_id: `geekhunter_${slug}_${row.id}`,
    title: f.title || row.id.replace(/-+/g, ' '),
    department: null,
    location: f.location || null,
    workplace_type: f.workplace_type || null,
    employment_type: f.employment_type || null,
    salary_min: f.salary_min || null, salary_max: f.salary_max || null, salary_currency: f.salary_currency || null, salary_interval: f.salary_interval || null,
    description: f.description || null,
    url: `${HOST}/pt/${slug}/jobs/${row.id}`,
    posted_at: f.posted_at || null,
    raw_data: { job_id: row.id, slug, skills: (ld && ld.skills) || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await request(`${HOST}/pt/${slug}/jobs`);
  mustBeOk('GeekHunter', r, `company page "${slug}"`);
  const board = parseBoard(r.text, slug);
  if (!board) throw new Error('GeekHunter unexpected page (retry)');
  let company = null;
  let logo = null;
  const jobs = await withDetails('GeekHunter', board.rows, opts, {
    keyOf: (row) => `geekhunter_${slug}_${row.id}`,
    detail: async (row) => {
      const d = await request(`${HOST}/pt/${slug}/jobs/${row.id}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      const ld = d.status === 200 ? ldJobPosting(d.text) : null;
      // A posting page without its JobPosting is one that closed: the link outlives the posting.
      if (d.status === 200 && !ld) return 'GONE';
      if (ld && ld.hiringOrganization) { company = company || ldFields(ld).company; logo = logo || str(ld.hiringOrganization.logo) || null; }
      return ld;
    },
    toJob: (row, ld) => toJob(row, slug, ld),
  });
  return { jobs, meta: { companyName: company, logoUrl: logo, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/(?:www\.)?geekhunter\.com(?:\.br)?\/(?:pt|en|es)\/([^/?#]+)\/jobs\/([^/?#]+)/i);
  if (!m) return 'SKIP';
  const r = await request(`${HOST}/pt/${m[1].toLowerCase()}/jobs/${m[2]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`GeekHunter HTTP ${r.status} (retry)`);
  return ldFields(ldJobPosting(r.text)).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
