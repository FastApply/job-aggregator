'use strict';
// JobScore adapter. Every employer's careers page is https://careers.jobscore.com/careers/{code}; slug = the
// company code.
//
// Read 2026-12-28 with a plain GET (no cookies, no login):
//   GET https://careers.jobscore.com/jobs/{code}/feed.json
//     -> {company_name, company_code, company_url, jobs: [{id, title, department, location, city, state,
//        country, job_type ("Full-time"), remote ("No"/"Yes"/"Hybrid"...), opened_date, last_updated_date,
//        public_salary_minimum, public_salary_maximum (in cents: 5500 = $55.00), currency_code,
//        public_compensation_interval ("per hour"), description (HTML), detail_url, apply_url, ...}]}
//   `remote` reads "No | Must be able to work onsite all of the time", "Yes | ...", "Hybrid | ...".
//   The feed is the whole board, text included, in one answer. An unknown code answers 404.
// Links of the shape /apply_flow/applications/go?job_id=... carry no company code; the apply page they
// lead to links the employer's careers page (/careers/{code}), which companyOf() reads.
const { stopIfAborted } = require('./stored-state');
const { client, mustBeOk, str, plain, htmlOrNull, workplaceOf, isoOrNull } = require('./board-kit');
const { normalizeSalaryInterval } = require('../utils/salary');

const request = client('JobScore', Number(process.env.JOBSCORE_GAP_MS || 500));
const HOST = 'https://careers.jobscore.com';

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?(?:careers|www)\.jobscore\.com\/(?:careers|jobs)\/([^/?#]+)/i);
  if (m) s = m[1];
  else if (/[/:?]/.test(s)) s = '';
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(s)) throw new Error(`JobScore HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/careers/${slugOf(slug)}`;

const cents = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n / 100 : null; };

/** The feed's `remote` answer -> 'remote' | 'hybrid' | 'onsite' | null. */
function workplace(v) {
  const head = str(v).split('|')[0].trim();
  if (/^yes\b/i.test(head)) return 'remote';
  if (/^no\b/i.test(head)) return 'onsite';
  return workplaceOf(head);
}

function toJob(j, slug) {
  const min = cents(j.public_salary_minimum);
  const max = cents(j.public_salary_maximum);
  return {
    external_id: `jobscore_${j.id}`,
    title: plain(j.title),
    department: str(j.department).trim() || null,
    location: str(j.location).trim() || [j.city, j.state, j.country].map((x) => str(x).trim()).filter(Boolean).join(', ') || null,
    workplace_type: workplace(j.remote),
    employment_type: str(j.job_type).trim() || null,
    salary_min: min || max,
    salary_max: max || min,
    salary_currency: min || max ? str(j.currency_code).trim().toUpperCase() || null : null,
    salary_interval: min || max ? normalizeSalaryInterval(j.public_compensation_interval) || null : null,
    description: htmlOrNull(j.description),
    url: str(j.detail_url).replace(/[?#].*$/, '') || `${HOST}/careers/${slug}/jobs/${j.url_slug || j.id}`,
    posted_at: isoOrNull(j.opened_date) || isoOrNull(j.created_on),
    raw_data: { job_id: j.id, slug, experience_level: j.experience_level || null, postal_code: j.postal_code || null },
  };
}

/** The feed body -> {company, jobs}, or null when it is not a JobScore feed. */
function parseFeed(text) {
  let d;
  try { d = JSON.parse(text); } catch { return null; }
  if (!d || !Array.isArray(d.jobs)) return null;
  return { company: str(d.company_name || d.company).trim() || null, jobs: d.jobs.filter((j) => j && j.id && j.title) };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  stopIfAborted(opts, 'JobScore');
  const r = await request(`${HOST}/jobs/${slug}/feed.json`, { accept: 'application/json' });
  mustBeOk('JobScore', r, `careers feed "${slug}"`);
  const feed = parseFeed(r.text);
  if (!feed) throw new Error('JobScore unexpected page (retry)');
  return { jobs: feed.jobs.map((j) => toJob(j, slug)), meta: { companyName: feed.company, capped: false } };
}

/** The company code behind an apply link's job id (/apply_flow/applications/go?job_id=...), or null. */
async function companyOf(jobId) {
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(str(jobId))) return null;
  const r = await request(`${HOST}/apply_flow/applications/go?job_id=${jobId}`);
  if (r.status === 404 || r.status === 410) return null;
  if (r.status !== 200) throw new Error(`JobScore HTTP ${r.status} on the apply page (retry)`);
  const code = (r.text.match(/\/careers\/([a-z0-9][a-z0-9_-]{0,80})(?=["'/?#])/i) || [])[1];
  return code ? code.toLowerCase() : null;
}

module.exports = { fetchJobs, companyOf, toJob, slugOf, careerUrl, parseFeed, workplace };
