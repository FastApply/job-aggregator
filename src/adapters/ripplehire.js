// RippleHire adapter (Indian enterprise ATS: Axis Bank, HDFC Bank, LTIMindtree, Mphasis, Paytm, ...).
// Every employer has a career site on its own subdomain, https://{tenant}.ripplehire.com/candidate/,
// and the site only lists jobs when its URL carries the employer's career-site token:
//   https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=CAREERSITE
// slug = "{tenant}/{token}" ("axisfinance/CfEL0ZX1PsWbRd5YeUE1"). The tenant is lower-cased; the
// token is case-sensitive and kept as written. A tenant with a dot is a full host (custom domain).
//
// Read 2026-12-14 with plain requests (no cookies, no login), the calls the career site's own
// Backbone app makes (candresource/candidate/entities/job.js):
//   POST /candidate/candidatejobsearch  form: careerSiteUrlParams={"page":N,"search":"*:*","token":T,
//        "source":"CAREERSITE","pagesize":100}, lang=en
//     -> {totalJobCount: 238, jobVoList: [{one job}, ...]}. Per job: jobSeq, jobTitle, locations,
//        jobReqExp ("2 - 5 Years"), jobMinExp/jobMaxExp, allowCareerSite. No text. page counts from 0;
//        a page past the last answers no jobs.
//   GET  /candidate/candidatejobdetail?token=T&jobSeq=N&source=CAREERSITE&lang=en
//     -> {companyVO: {companyName, companyCd, logoImage, ...}, jobVO: {jobDesc (HTML), jobSkills (HTML),
//        jobPostingDate "05-Oct-2026", jobStatus ACTIVE/CLOSED, jobTypeCustom3 "Work From Office",
//        publishDetails {CAREER_SITE: ISO time}}}.
// Both answer JSON only with Accept: application/json, as the site's app sends. Without it they answer
// XML whose serializer mangles every closing HTML tag in jobDesc ("</p>" comes out as "<\n"), so the
// XML form is not usable for text.
// A wrong token (dead, or another employer's) answers HTTP 500 "An unexpected error occurred" on the list.
//
// allowCareerSite: some tokens are not the public career site. LTIMindtree has one token listing
// 20,910 jobs, every one allowCareerSite=N (internal / referral openings), and another listing the
// 1,478 public ones (Y). Only Y jobs are kept, so a seeded internal token yields an empty board.
//
// Posting URL: the site routes #detail/job/{jobSeq} client-side, so a job's url is the career-site URL
// plus that hash. A board costs one list request per 100 jobs plus one detail request per new job.
const { describedSet, stopIfAborted } = require('./stored-state');
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const PAGE_SIZE = 100;
const MAX_PAGES = 200; // 20,000 jobs (Axis Bank, the largest seen, has ~9,200)
// Postings read for their text per crawl; past that a job is stored without text and the
// description backfill fills it (LATER_TEXT_ATS).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.RIPPLEHIRE_GAP_MS || 600);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every tenant is the same RippleHire application.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

const TENANT = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{0,252}\.[a-z]{2,}$/;
const TOKEN = /^[A-Za-z0-9]{8,64}$/;

/** "{tenant}/{token}", from a slug or a career-site / posting URL that carries ?token=. */
function slugOf(slug) {
  const raw = String(slug || '').trim();
  let tenant = '';
  let token = '';
  const url = raw.match(/^https?:\/\/([^/?#]+)/i);
  if (url) {
    const host = url[1].toLowerCase().replace(/:\d+$/, '');
    tenant = host.endsWith('.ripplehire.com') ? host.slice(0, -'.ripplehire.com'.length) : host;
    const t = raw.match(/[?&]token=([^&#]+)/);
    token = t ? decodeURIComponent(t[1]) : '';
  } else {
    const i = raw.indexOf('/');
    tenant = (i < 0 ? raw : raw.slice(0, i)).toLowerCase();
    token = i < 0 ? '' : raw.slice(i + 1);
  }
  const tenantOk = tenant.includes('.') ? HOST.test(tenant) : TENANT.test(tenant);
  if (!tenantOk || !TOKEN.test(token)) throw new Error(`RippleHire HTTP 404 (not found): bad slug "${slug}"`);
  return `${tenant}/${token}`;
}

const split = (slug) => { const [tenant, token] = slug.split('/'); return { tenant, token }; };
const hostOf = (tenant) => (tenant.includes('.') ? tenant : `${tenant}.ripplehire.com`);
const siteUrl = (slug) => { const { tenant, token } = split(slug); return `https://${hostOf(tenant)}/candidate/?token=${encodeURIComponent(token)}&lang=en&source=CAREERSITE`; };
const careerUrl = (slug) => siteUrl(slugOf(slug));
const jobUrl = (slug, jobSeq) => `${siteUrl(slug)}#detail/job/${jobSeq}`;

const str = (v) => (v == null ? '' : String(v));
const plain = (v) => decodeEntities(str(v)).replace(/\s+/g, ' ').trim();

/** The list answer: {total, rows: [{jobSeq, title, location, exp, minExp, maxExp, careerSite}]}, or null when it is not one. */
function parseList(body) {
  if (!body || typeof body !== 'object' || !('totalJobCount' in body || 'jobVoList' in body)) return null;
  const total = Number(body.totalJobCount);
  const rows = [];
  for (const r of Array.isArray(body.jobVoList) ? body.jobVoList : []) {
    const jobSeq = str(r && (r.jobSeq ?? r.jobId)).trim();
    if (!/^\d+$/.test(jobSeq)) continue;
    rows.push({
      jobSeq,
      title: plain(r.jobTitle),
      location: cleanPlace(r.locations || r.jobLocation),
      exp: plain(r.jobReqExp) || null,
      minExp: r.jobMinExp ?? null,
      maxExp: r.jobMaxExp ?? null,
      careerSite: r.allowCareerSite || null,
    });
  }
  return { total: body.totalJobCount != null && Number.isFinite(total) ? total : null, rows };
}

// "Select Location" is the site's empty dropdown value, stored by some employers (LTIMindtree).
function cleanPlace(s) {
  const t = plain(s);
  return t && !/^select location$/i.test(t) ? t : null;
}

/** The detail answer: {company, job} (job null when the answer has no jobVO), or null when it is not one. */
function parseJob(body) {
  if (!body || typeof body !== 'object' || !('companyVO' in body || 'jobVO' in body)) return null;
  const c = body.companyVO || {};
  const company = {
    name: plain(c.companyName) || null,
    code: c.companyCd || null,
    logo: c.socialMediaLogoImage ? { kind: 'socialMediaLogoImage', file: c.socialMediaLogoImage }
      : c.logoImage ? { kind: 'logoImage', file: c.logoImage } : null,
  };
  const j = body.jobVO;
  if (!j || typeof j !== 'object') return { company, job: null };
  return {
    company,
    job: {
      jobSeq: str(j.jobSeq),
      title: plain(j.jobTitle),
      status: j.jobStatus || null,
      careerSite: j.allowCareerSite || null,
      description: str(j.jobDesc).trim() || null,
      skills: str(j.jobSkills).trim() || null,
      location: cleanPlace(j.locations || j.jobLocation),
      postingDate: j.jobPostingDate || null,
      publishedAt: (j.publishDetails && j.publishDetails.CAREER_SITE) || null,
      workMode: plain(j.jobTypeCustom3) || null,
      businessUnit: plain(j.bussinessUnit) || null,
    },
  };
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** "05-Oct-2026" -> "2026-10-05"; null when it is not that shape. */
function parseDate(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  const mon = m && MONTHS[m[2].toLowerCase()];
  if (!mon) return null;
  return `${m[3]}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

// jobTypeCustom3 is an employer-defined field; read only when it says something we recognise.
function workplaceOf(s) {
  const t = String(s || '').toLowerCase();
  if (/hybrid/.test(t)) return 'hybrid';
  if (/work from home|\bwfh\b|remote/.test(t)) return 'remote';
  if (/work from office|\bwfo\b|on.?site|in.?office/.test(t)) return 'onsite';
  return null;
}

/** The posting's HTML: the description, with the skills block after it when the employer wrote one. */
function descriptionOf(job) {
  if (!job) return null;
  const desc = (job.description || '').trim();
  const skills = (job.skills || '').trim();
  const text = (h) => h.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const html = skills && text(skills) && !text(desc).includes(text(skills)) ? `${desc}\n<h3>Skills</h3>\n${skills}` : desc;
  return text(html) ? html : null;
}

/**
 * @param {object} row a list row
 * @param {string} slug
 * @param {object|null} job the parsed detail, when it was read
 */
function toJob(row, slug, job = null) {
  const d = job || {};
  return {
    external_id: `ripplehire_${row.jobSeq}`,
    title: row.title || d.title || '',
    department: d.businessUnit || null,
    location: row.location || d.location || null,
    workplace_type: workplaceOf(d.workMode),
    employment_type: null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: descriptionOf(job),
    url: jobUrl(slug, row.jobSeq),
    posted_at: parseDate(d.postingDate) || d.publishedAt || null,
    raw_data: { job_seq: Number(row.jobSeq), slug, experience: row.exp || null, min_exp_years: row.minExp ? Number(row.minExp) : null, max_exp_years: row.maxExp ? Number(row.maxExp) : null, work_mode: d.workMode || null },
  };
}

async function request(url, { form = null, retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, {
        method: form ? 'POST' : 'GET',
        headers: { 'user-agent': UA, accept: 'application/json', ...(form ? { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(45000),
      });
    } catch (e) {
      // DNS and connection failures stay transient: local DNS drops look the same as a dead host.
      if (attempt < retries) { await sleep(3000 * attempt); continue; }
      throw new Error(`RippleHire network error (retry): ${e.message}`);
    }
    const text = await res.text().catch(() => '');
    if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(5000 * attempt); continue; }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json };
  }
}

const listForm = (token, page) => ({
  careerSiteUrlParams: JSON.stringify({ page, search: '*:*', token, source: 'CAREERSITE', pagesize: PAGE_SIZE }),
  lang: 'en',
});

async function getDetail(slug, jobSeq) {
  const { tenant, token } = split(slug);
  const q = new URLSearchParams({ token, jobSeq: String(jobSeq), source: 'CAREERSITE', lang: 'en' });
  const r = await request(`https://${hostOf(tenant)}/candidate/candidatejobdetail?${q}`);
  return r.status === 200 ? parseJob(r.json) : null;
}

const logoUrl = (tenant, company) => (company && company.logo && company.code
  ? `https://${hostOf(tenant)}/candidate/getcandidatelogo/${company.logo.kind}/${encodeURIComponent(company.logo.file)}/${encodeURIComponent(company.code)}`
  : null);

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const { tenant, token } = split(slug);
  const listUrl = `https://${hostOf(tenant)}/candidate/candidatejobsearch`;
  const rows = [];
  const seen = new Set();
  let capped = false;
  let total = null;
  for (let page = 0; ; page++) {
    stopIfAborted(opts, 'RippleHire');
    const r = await request(listUrl, { form: listForm(token, page) });
    if (r.status === 500 && page === 0 && /unexpected error/i.test(r.text)) {
      // Answered the same three times: the token is not (or no longer) this site's. Permanent, so
      // the crawler holds the board back and retires it only once the miss has lasted a week.
      throw new Error('RippleHire HTTP 404 (not found): token rejected');
    }
    if (r.status !== 200) throw new Error(`RippleHire HTTP ${r.status} on page ${page} (retry)`);
    const list = parseList(r.json);
    if (!list) throw new Error('RippleHire unexpected page (retry)');
    if (total == null) total = list.total;
    let added = 0;
    for (const row of list.rows) {
      if (seen.has(row.jobSeq)) continue;
      seen.add(row.jobSeq);
      added++;
      if (row.careerSite === 'N') continue; // not on the public career site (internal / referral)
      rows.push(row);
    }
    if (!added || (total != null && seen.size >= total)) break;
    if (page + 1 >= MAX_PAGES) { capped = true; break; }
  }

  const described = describedSet(opts);
  const jobs = [];
  let company = null;
  let read = 0;
  for (const row of rows) {
    stopIfAborted(opts, 'RippleHire');
    const key = `ripplehire_${row.jobSeq}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let detail = null;
    if (read++ < MAX_DETAILS) detail = await getDetail(slug, row.jobSeq).catch(() => null);
    if (detail && !company && detail.company.name) company = detail.company;
    const job = detail && detail.job;
    // Closed or taken off the career site between the list and the detail read: not a live posting.
    if (job && ((job.status && job.status !== 'ACTIVE') || job.careerSite === 'N')) continue;
    jobs.push(toJob(row, slug, job));
  }
  // Every posting already stored: one detail read still names the employer and its logo when needed.
  if (!company && rows.length && (opts.needsLogo || !opts.companyName)) {
    const detail = await getDetail(slug, rows[0].jobSeq).catch(() => null);
    if (detail && detail.company.name) company = detail.company;
  }
  return { jobs, meta: { companyName: company ? company.name : null, logoUrl: logoUrl(tenant, company), capped } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const u = String(url || '');
  let slug;
  try { slug = slugOf(u); } catch { return 'SKIP'; }
  const m = u.match(/#(?:detail|apply)\/job\/(\d+)/) || u.match(/[?&]jobSeq=(\d+)/);
  if (!m) return 'SKIP';
  const { tenant, token } = split(slug);
  const q = new URLSearchParams({ token, jobSeq: m[1], source: 'CAREERSITE', lang: 'en' });
  const r = await request(`https://${hostOf(tenant)}/candidate/candidatejobdetail?${q}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`RippleHire HTTP ${r.status} (retry)`);
  const d = parseJob(r.json);
  if (!d) throw new Error('RippleHire unexpected page (retry)');
  if (!d.job || (d.job.status && d.job.status !== 'ACTIVE') || d.job.careerSite === 'N') return 'SKIP';
  const html = descriptionOf(d.job);
  return html && html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length >= 20 ? html : 'SKIP';
}

module.exports = {
  fetchJobs, fetchDescription, toJob, slugOf, careerUrl, jobUrl, parseList, parseJob, parseDate, workplaceOf,
  descriptionOf, fetchTimeoutMs, wantsStoredState: true, boardLogo: true,
};
