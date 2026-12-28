'use strict';
// Mindsight adapter (Brazilian ATS). Every employer's page is a path on one host:
// https://oportunidades.mindsight.com.br/{slug}; slug = the path.
//
// Read 2026-12-28 with plain GETs (no cookies, no login). Both pages are Next.js and carry their data
// in <script id="__NEXT_DATA__"> (props.pageProps):
//   GET https://oportunidades.mindsight.com.br/{slug} -> publicJobPostings: [{id, name, city, state,
//     country, work_model (IN_PERSON | HYBRID | REMOTE), hire_model (EFFECTIVE_CLT, INTERN, ...),
//     start_salary_range, end_salary_range, external_publication_start_at, publication_path_segment}]
//   GET .../{slug}/{id} -> businessName, and jobPost: a schema.org JobPosting (title, description HTML,
//     datePosted, hiringOrganization, jobLocation), and expiredJobPostingPublication. A posting whose
//     publication ran out stays in the list for a while with jobPost null and that flag true.
// An unknown path answers 404.
// A board costs one request plus one per posting not yet described.
const { client, mustBeOk, str, plain, nextPageProps, ldFields, isoOrNull, withDetails } = require('./board-kit');

const request = client('Mindsight', Number(process.env.MINDSIGHT_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const HOST = 'https://oportunidades.mindsight.com.br';
const RESERVED = new Set(['_next', 'api', 'static', 'favicon.ico', 'login', 'pt', 'en', 'es']);

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?oportunidades\.mindsight\.com\.br\/([^/?#]+)/i);
  if (m) s = m[1];
  else if (/[/:?]/.test(s)) s = '';
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(s) || RESERVED.has(s)) throw new Error(`Mindsight HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/${slugOf(slug)}`;

const WORK = { IN_PERSON: 'onsite', HYBRID: 'hybrid', REMOTE: 'remote' };
const HIRE = [[/INTERN|ESTAG/, 'Internship'], [/TEMPOR/, 'Temporary'], [/PJ|FREELA|CONTRACT/, 'Contract'], [/APPRENTICE|APRENDIZ/, 'Apprenticeship'], [/CLT|EFFECTIVE/, 'Permanent']];

/** The employer page -> rows, or null when the page carries no posting list. */
function parseBoard(html) {
  const pp = nextPageProps(html);
  if (!pp || !Array.isArray(pp.publicJobPostings)) return null;
  return { rows: pp.publicJobPostings.filter((j) => j && j.id != null && j.name) };
}

/** The posting page -> {company, ld, expired}; ld is null when the posting is closed. Null when it is not a posting page. */
function parseJob(html) {
  const pp = nextPageProps(html);
  if (!pp || !('jobPost' in pp)) return null;
  return { company: str(pp.businessName).trim() || null, ld: pp.jobPost || null, expired: pp.expiredJobPostingPublication === true };
}

function toJob(row, slug, job = null) {
  const f = ldFields(job && job.ld);
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const min = num(row.start_salary_range);
  const max = num(row.end_salary_range);
  const hire = (HIRE.find(([re]) => re.test(str(row.hire_model).toUpperCase())) || [])[1] || null;
  return {
    external_id: `mindsight_${slug}_${row.id}`,
    title: plain(row.name),
    department: null,
    location: [row.city, row.state, row.country].map((x) => str(x).trim()).filter(Boolean).join(', ') || f.location || null,
    workplace_type: WORK[str(row.work_model).toUpperCase()] || null,
    employment_type: hire,
    salary_min: min || max, salary_max: max || min, salary_currency: min || max ? 'BRL' : null, salary_interval: min || max ? 'monthly' : null,
    description: f.description || null,
    url: `${HOST}/${slug}/${row.id}`,
    posted_at: isoOrNull(row.external_publication_start_at) || f.posted_at || isoOrNull(row.created_at),
    raw_data: { job_id: row.id, slug, hire_model: row.hire_model || null, positions: row.positions || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await request(`${HOST}/${slug}`);
  mustBeOk('Mindsight', r, `employer page "${slug}"`);
  const board = parseBoard(r.text);
  if (!board) throw new Error('Mindsight unexpected page (retry)');
  let company = null;
  const jobs = await withDetails('Mindsight', board.rows, opts, {
    keyOf: (row) => `mindsight_${slug}_${row.id}`,
    detail: async (row) => {
      const d = await request(`${HOST}/${slug}/${row.id}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      const job = d.status === 200 ? parseJob(d.text) : null;
      if (job && job.company) company = job.company;
      return job && job.expired && !job.ld ? 'GONE' : job;
    },
    toJob: (row, job) => toJob(row, slug, job),
  });
  return { jobs, meta: { companyName: company, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/oportunidades\.mindsight\.com\.br\/([^/?#]+)\/(\d+)/i);
  if (!m) return 'SKIP';
  const r = await request(`${HOST}/${m[1].toLowerCase()}/${m[2]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Mindsight HTTP ${r.status} (retry)`);
  const job = parseJob(r.text);
  if (!job) throw new Error('Mindsight unexpected page (retry)');
  return ldFields(job.ld).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, parseJob, fetchTimeoutMs, wantsStoredState: true };
