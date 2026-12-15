// Gupy adapter (Brazilian ATS: Ambev, Localiza, Renner, Cogna, Vivo, ...). Every employer has a
// career page on its own subdomain, https://{slug}.gupy.io/. slug = the subdomain.
//
// Read 2026-12-15 with plain GETs (no cookies, no login); robots.txt allows / and disallows only
// /companies and /candidates. Both pages are Next.js pages whose server data is in
// <script id="__NEXT_DATA__">:
//   GET https://{slug}.gupy.io/ -> props.pageProps:
//     careerPage {name, urlLogo, subdomain, ...}
//     jobs [{id, title, type: "vacancy_type_effective" | _internship | _apprentice | _temporary |
//            _talent_pool | ..., department, workplace: {workplaceType: on-site|hybrid|remote,
//            address: {city, state, stateShortName, country}}, quickApply}]
//     Every published job is in that one list (Localiza 773, Ambev 358); there is no paging.
//   GET https://{slug}.gupy.io/jobs/{id} -> props.pageProps.job: name, description,
//     responsibilities, prerequisites, relevantExperiences (four HTML blocks, shown on the page
//     under "Descrição da vaga", "Responsabilidades e atribuições", "Requisitos e qualificações",
//     "Informações adicionais"), publishedAt (ISO), status "published", jobType, workplaceType,
//     addressCity/State/Country, registerEndDate, expiresAt, company {language}.
// An unknown subdomain answers 404. A job that is gone answers 307 to /candidates/signin.
// "vacancy_type_talent_pool" rows are standing talent pools (banco de talentos), not openings,
// and are dropped.
// A board costs one request plus one per posting not yet described.
const { describedSet, stopIfAborted } = require('./stored-state');
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Postings read for their text per crawl; past that a job is stored without text and the
// description backfill fills it (LATER_TEXT_ATS).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.GUPY_GAP_MS || 500);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Gupy application.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Gupy's own hosts, never an employer's career page.
const VENDOR_HOSTS = new Set(['www', 'portal', 'api', 'app', 'login', 'help', 'blog', 'status', 'attachments', 'career-page-prod',
  'suporte-candidatos', 'suporte', 'pravoce', 'conteudos', 'developers', 'docs', 'static', 'cdn', 'assets', 'empresa', 'recrutamento',
  'employability-portal', 'private-api', 'gupy-io']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.gupy\.io(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Gupy HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.gupy.io`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;
const jobUrl = (slug, id) => `${baseOf(slug)}/jobs/${id}`;

const str = (v) => (v == null ? '' : String(v));
const plain = (v) => decodeEntities(str(v)).replace(/\s+/g, ' ').trim();

/** The __NEXT_DATA__ pageProps of a Gupy page, or null when the page has none. */
function pageProps(html) {
  const m = String(html || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try {
    const d = JSON.parse(m[1]);
    return (d && d.props && d.props.pageProps) || null;
  } catch {
    return null;
  }
}

const COUNTRY = { brasil: 'Brazil' };
function placeOf(a) {
  if (!a || typeof a !== 'object') return null;
  const country = plain(a.country);
  const parts = [plain(a.city), plain(a.state), COUNTRY[country.toLowerCase()] || country].filter(Boolean);
  return parts.length ? [...new Set(parts)].join(', ') : null;
}

function workplaceOf(s) {
  const t = String(s || '').toLowerCase();
  if (t === 'remote') return 'remote';
  if (t === 'hybrid') return 'hybrid';
  if (t === 'on-site' || t === 'onsite') return 'onsite';
  return null;
}

// Gupy's job types as words normalizeEmploymentType reads; the rest say nothing about the hours.
const TYPE = {
  vacancy_type_effective: 'Permanent',
  vacancy_type_internship: 'Internship',
  vacancy_type_summer: 'Internship',
  vacancy_type_temporary: 'Temporary',
  vacancy_type_freelancer: 'Contract',
  vacancy_type_autonomous: 'Contract',
  vacancy_legal_entity: 'Contract',
  vacancy_type_legal_entity: 'Contract',
  vacancy_type_volunteer: 'Volunteer',
};
const isTalentPool = (type) => /talent_pool/.test(String(type || ''));

/** The career page: {company: {name, logo}, rows: [...]}, or null when it is not one. */
function parseBoard(html) {
  const pp = pageProps(html);
  if (!pp || !Array.isArray(pp.jobs) || !pp.careerPage) return null;
  const cp = pp.careerPage;
  const name = plain(cp.name);
  const logo = str(cp.urlLogo).trim();
  const rows = [];
  for (const j of pp.jobs) {
    const id = str(j && j.id).trim();
    if (!/^\d+$/.test(id) || isTalentPool(j.type)) continue;
    const w = j.workplace || {};
    rows.push({
      id,
      title: plain(j.title),
      type: j.type || null,
      department: plain(j.department) || null,
      location: placeOf(w.address),
      workplace: workplaceOf(w.workplaceType),
      quickApply: j.quickApply === true,
    });
  }
  return {
    company: {
      // "Confidencial" is the name Gupy gives a page whose employer is not named.
      name: name && !/^confidencial$/i.test(name) ? name : null,
      logo: logo && !/confidencial_logo/i.test(logo) ? logo : null,
    },
    rows,
  };
}

const HEADINGS = {
  pt: ['Responsabilidades e atribuições', 'Requisitos e qualificações', 'Informações adicionais'],
  es: ['Responsabilidades y atribuciones', 'Requisitos y calificaciones', 'Información adicional'],
  en: ['Responsibilities', 'Requirements and qualifications', 'Additional information'],
};
const textOf = (h) => decodeEntities(String(h || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The posting's HTML: the description, then the other blocks under the page's own headings. */
function descriptionOf(job, lang = 'pt') {
  if (!job) return null;
  const heads = HEADINGS[String(lang || '').slice(0, 2).toLowerCase()] || HEADINGS.pt;
  const parts = [];
  if (textOf(job.description)) parts.push(String(job.description).trim());
  [job.responsibilities, job.prerequisites, job.relevantExperiences].forEach((block, i) => {
    if (textOf(block)) parts.push(`<h3>${heads[i]}</h3>\n${String(block).trim()}`);
  });
  return parts.length ? parts.join('\n') : null;
}

/** The job page: {job} with the fields used, or null when it is not one. */
function parseJob(html) {
  const pp = pageProps(html);
  if (!pp || !pp.job || typeof pp.job !== 'object') return null;
  const j = pp.job;
  const lang = (j.company && j.company.language) || j.jobLanguage || 'pt';
  return {
    id: str(j.id),
    title: plain(j.name),
    status: j.status || null,
    internal: j.isInternalMobility === true || j.publicationType === 'internal',
    type: j.jobType || null,
    workplace: workplaceOf(j.workplaceType),
    location: placeOf({ city: j.addressCity, state: j.addressState, country: j.addressCountry }),
    description: descriptionOf(j, lang),
    publishedAt: j.publishedAt || null,
    registerEndDate: j.registerEndDate || null,
    expiresAt: j.expiresAt || null,
    code: j.code || null,
  };
}

const live = (job) => job && (!job.status || job.status === 'published') && !job.internal;

function toJob(row, slug, job = null) {
  const d = job || {};
  const type = row.type || d.type;
  return {
    external_id: `gupy_${row.id}`,
    title: row.title || d.title || '',
    department: row.department || null,
    location: row.location || d.location || null,
    workplace_type: row.workplace || d.workplace || null,
    employment_type: TYPE[type] || null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: d.description || null,
    url: jobUrl(slug, row.id),
    posted_at: d.publishedAt || null,
    raw_data: {
      job_id: Number(row.id), slug, job_type: type || null, quick_apply: row.quickApply || false,
      code: d.code || null, register_end_date: d.registerEndDate || null, expires_at: d.expiresAt || null,
    },
  };
}

async function request(url, { retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8' },
        redirect: 'manual',
        signal: AbortSignal.timeout(45000),
      });
    } catch (e) {
      // DNS and connection failures stay transient: local DNS drops look the same as a dead host.
      if (attempt < retries) { await sleep(3000 * attempt); continue; }
      throw new Error(`Gupy network error (retry): ${e.message}`);
    }
    const text = await res.text().catch(() => '');
    if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(5000 * attempt); continue; }
    return { status: res.status, location: res.headers.get('location') || '', text };
  }
}

const gone = (r) => r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400 && /\/candidates\/signin|\/404/.test(r.location));

async function getJob(slug, id) {
  const r = await request(jobUrl(slug, id));
  if (gone(r)) return { gone: true };
  return r.status === 200 ? parseJob(r.text) : null;
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  stopIfAborted(opts, 'Gupy');
  const r = await request(`${baseOf(slug)}/`);
  if (r.status === 404 || r.status === 410) throw new Error(`Gupy HTTP ${r.status} (not found): no career page "${slug}"`);
  if (r.status !== 200) throw new Error(`Gupy HTTP ${r.status} on the career page (retry)`);
  const board = parseBoard(r.text);
  if (!board) throw new Error('Gupy unexpected page (retry)');

  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (const row of board.rows) {
    stopIfAborted(opts, 'Gupy');
    const key = `gupy_${row.id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let job = null;
    if (read++ < MAX_DETAILS) job = await getJob(slug, row.id).catch(() => null);
    if (job && job.gone) continue; // taken down between the list and the detail read
    if (job && !live(job)) continue;
    jobs.push(toJob(row, slug, job));
  }
  return { jobs, meta: { companyName: board.company.name, logoUrl: board.company.logo, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const u = String(url || '');
  let slug;
  try { slug = slugOf(u); } catch { return 'SKIP'; }
  const m = u.match(/\/jobs\/(\d+)/);
  if (!m) return 'SKIP';
  const r = await request(jobUrl(slug, m[1]));
  if (gone(r)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Gupy HTTP ${r.status} (retry)`);
  const job = parseJob(r.text);
  if (!job) throw new Error('Gupy unexpected page (retry)');
  if (!live(job)) return 'SKIP';
  return job.description && textOf(job.description).length >= 20 ? job.description : 'SKIP';
}

module.exports = {
  fetchJobs, fetchDescription, toJob, slugOf, careerUrl, jobUrl, parseBoard, parseJob, descriptionOf, placeOf, workplaceOf,
  fetchTimeoutMs, wantsStoredState: true, boardLogo: true,
};
