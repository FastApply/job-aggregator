// Polymer adapter — hosted job boards at https://jobs.polymer.co/{org}. slug = the organisation's path.
//
// jobs.polymer.co itself sits behind a Cloudflare challenge (a plain GET answers 403 "Just a moment..."),
// so the board pages are not read. Polymer's own public job-board API is, no key. Read 2026-12-08:
//   GET https://api.polymer.co/v1/hire/organizations/{org}/jobs?page=N
//     -> {items:[{id, hash_id, title, country, state_region, city, display_location, kind_pretty,
//                 remoteness_pretty (Remote / Hybrid / On-site), job_category_name, salary_pretty,
//                 published_at, job_post_url, organization_name}], meta:{total, page, count, organization_name}}
//        The list has no description. A page past the last answers items: [] (its meta.next_page still
//        counts up). meta.total is the number of pages, not of jobs (axoft: 8 jobs, total 1), so it is not
//        used; the walk stops on is_last or on an empty page.
//   GET https://api.polymer.co/v1/hire/organizations/{org}/jobs/{id}
//     -> the same fields plus description (HTML), department, kind, archived_at.
// Unknown organisation -> 422 {"errors":{"general":["no careers_page found"]}}. An organisation with no
// openings -> 200 with items: [] and total 0 (runloop).
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API = 'https://api.polymer.co/v1/hire/organizations';
const MAX_PAGES = 50;
// Postings read for their text per board; past that a job keeps its list row (no description).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.POLYMER_GAP_MS || 600);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same API.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?jobs\.polymer\.co\/([^/?#]+)/i);
  if (m) s = m[1];
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(s)) throw new Error(`Polymer HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `https://jobs.polymer.co/${slug}`;

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Polymer network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, body };
  }
}

const unknownOrg = (r) => r.status === 404 || (r.status === 422 && /no careers_page found|organization"?:\["could not be found/i.test(JSON.stringify(r.body || '')));

const WORKPLACE = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'onsite', onsite: 'onsite', 'in-office': 'onsite' };

// "$120k – $150k", "$40 - $60 / hour", "€55,000 - €70,000 per year". Anything else gives no numbers.
function parseSalary(s) {
  const t = String(s || '');
  const nums = [...t.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k)?/gi)]
    .map((m) => Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)).filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return { min: null, max: null, currency: null, interval: null };
  const currency = /\$|USD/i.test(t) ? 'USD' : /€|EUR/i.test(t) ? 'EUR' : /£|GBP/i.test(t) ? 'GBP' : null;
  const interval = /hour|\/\s*hr/i.test(t) ? 'hour' : /month/i.test(t) ? 'month' : /week/i.test(t) ? 'week' : /year|annual|\/\s*yr/i.test(t) ? 'year' : null;
  return { min: nums[0], max: nums[1] || nums[0], currency, interval };
}

/**
 * @param {object} row a list item
 * @param {object|null} detail the job's own answer, when it was read
 */
function toJob(row, slug, detail = null) {
  const d = detail || {};
  const pay = parseSalary(row.salary_pretty || d.salary_pretty);
  const id = row.id ?? row.job_id;
  const place = [row.city, row.state_region, row.country].filter((x) => typeof x === 'string' && x.trim()).join(', ');
  const department = d.department && d.department !== 'None' ? d.department : row.job_category_name || null;
  return {
    external_id: `polymer_${id}`,
    title: String(row.title || d.title || '').trim(),
    department: department || null,
    location: row.display_location || place || null,
    workplace_type: WORKPLACE[String(row.remoteness_pretty || '').toLowerCase()] || null,
    employment_type: row.kind_pretty || null,
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.min ? pay.currency : null,
    salary_interval: pay.min ? pay.interval : null,
    description: typeof d.description === 'string' && d.description.trim() ? d.description.trim() : null,
    url: row.job_post_url || `${careerUrl(slug)}/${id}`,
    posted_at: row.published_at || row.created_at || null,
    raw_data: { id, slug, hash_id: row.hash_id || null, salary: row.salary_pretty || null, remote_city: row.remote_restriction_city || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let companyName = null;
  let capped = false;
  for (let page = 1; ; page++) {
    const r = await getJson(`${API}/${encodeURIComponent(slug)}/jobs?page=${page}`);
    if (unknownOrg(r)) throw new Error('Polymer HTTP 404 (not found)');
    if (r.status !== 200 || !r.body || !Array.isArray(r.body.items)) throw new Error(`Polymer unexpected answer, status ${r.status} (retry)`);
    const meta = r.body.meta || {};
    if (!companyName && meta.organization_name) companyName = meta.organization_name;
    const got = r.body.items.filter((x) => x && (x.id ?? x.job_id) != null && !seen.has(String(x.id ?? x.job_id)));
    for (const x of got) { seen.add(String(x.id ?? x.job_id)); rows.push(x); }
    if (!got.length || meta.is_last === true) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'Polymer');
    const key = `polymer_${rows[i].id ?? rows[i].job_id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let detail = null;
    if (read++ < MAX_DETAILS) {
      const r = await getJson(`${API}/${encodeURIComponent(slug)}/jobs/${rows[i].id ?? rows[i].job_id}`).catch(() => null);
      if (r && r.status === 200 && r.body && typeof r.body === 'object') detail = r.body;
    }
    jobs.push(toJob(rows[i], slug, detail));
  }
  return { jobs, meta: { companyName, logoUrl: null, capped } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has no body. */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https?:\/\/jobs\.polymer\.co\/([^/?#]+)\/(\d+)(?:[/?#]|$)/i);
  if (!m) return 'SKIP';
  const r = await getJson(`${API}/${encodeURIComponent(m[1].toLowerCase())}/jobs/${m[2]}`);
  if (r.status === 404 || r.status === 410 || r.status === 422) return 'SKIP';
  if (r.status !== 200 || !r.body) throw new Error(`Polymer unexpected answer, status ${r.status} (retry)`);
  if (r.body.archived_at) return 'SKIP';
  const d = typeof r.body.description === 'string' ? r.body.description.trim() : '';
  return d.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseSalary, fetchTimeoutMs, wantsStoredState: true };
