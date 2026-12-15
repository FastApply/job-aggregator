// Onlyfy adapter (ex-Prescreen, XING/New Work's ATS for German-speaking employers: Jungheinrich,
// Siemens Personaldienstleistungen, SNIPES, Julius Blum, freenet, Leica Geosystems, ...). Every
// employer has a career page on its own subdomain, https://{slug}.onlyfy.jobs/. slug = the subdomain
// (the old hosts {slug}.prescreenapp.io and {slug}.onlyfy.io use the same slug).
//
// Read 2026-12-15 with plain GETs (no cookies, no login). robots.txt disallows only /recruiter/ and
// /change_language and asks for Crawl-delay 1, so every request in the process is at least 1 s apart.
//   GET https://{slug}.onlyfy.jobs/ -> 307 to /{locale} (the board's own default language; asking
//     for another one can 307 again). An unknown subdomain answers 404: DNS and TLS are wildcards, so
//     the status is the only sign a board exists. A board that was renamed 307s to its new host.
//   GET /{locale}?page=N&jobs_per_page=15 -> a Next.js page whose server data is the RSC "flight"
//     text in self.__next_f.push([1,"..."]) chunks; with the header `RSC: 1` the same data comes back
//     bare (text/x-component, a third of the size). It holds
//       jobsData {data: [{id, title, cityName, positionTypeName, publishedAt, createdAt, jobAdUrl
//                 (https://{slug}.onlyfy.jobs/job/{handle}), customFields, areApplicationsStopped}],
//                 meta: {totalItems, currentPage, itemsPerPage, totalPages}}
//       pageConfig {logoUrl, ...}, and the company name as the page <title>.
//     jobs_per_page is capped at 15 by the server; past the last page it 307s back to /{locale}.
//     Only this list says a posting is open: a delisted posting still renders, so it ends by
//     dropping off the list.
//   GET /job/show/{handle}/full?lang={locale}&mode=candidate -> the job ad document (the iframe the
//     job page shows): server HTML in <div id="jobAdContainer"> for the standard template, or in
//     <main> for an employer-designed one. An unknown handle answers 404. HTML comments in it can
//     hold the recruiter's contact data and are removed with the scripts and styles.
//   GET /{locale}/job/{handle} -> a JobPosting JSON-LD, only when the employer lets the job be
//     indexed (about half the boards): datePosted, employmentType, jobLocation.address
//     {addressLocality, addressCountry}, jobLocationType TELECOMMUTE. Its description is cut to
//     200 characters and is not used. Only the country and the remote flag are taken from it.
// A board costs one request per 15 postings, plus one or two per posting not yet described.
const { describedSet, stopIfAborted } = require('./stored-state');
const { decodeEntities } = require('./html-entities');
const { withCountry } = require('../utils/place-country');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Postings read for their text per crawl; past that a job is stored without text and the
// description backfill fills it (LATER_TEXT_ATS).
const MAX_DETAILS = 300;
// List pages read per board: 15 postings each, so 3,000 postings.
const MAX_PAGES = 200;
// Job pages read for JSON-LD before deciding a board has indexing turned off.
const LD_PROBES = 2;
const MIN_GAP_MS = Number(process.env.ONLYFY_GAP_MS || 1000);
const fetchTimeoutMs = 45 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Onlyfy application.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Onlyfy's own hosts and test tenants, never an employer's career page.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'admin', 'static', 'content', 'cdn', 'assets', 'help', 'support', 'status',
  'docs', 'blog', 'login', 'auth', 'mail', 'staging', 'demo', 'test', 'sandbox', 'forbidden', 'prescreen', 'sebastian-test',
  'musterfrau-ps22']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.(?:onlyfy\.jobs|onlyfy\.io|prescreenapp\.io)(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Onlyfy HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.onlyfy.jobs`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;
const jobUrl = (slug, handle) => `${baseOf(slug)}/job/${handle}`;
const showUrl = (slug, handle, locale) => `${baseOf(slug)}/job/show/${handle}/full?${locale ? `lang=${encodeURIComponent(locale)}&` : ''}mode=candidate`;

const str = (v) => (v == null ? '' : String(v));
const plain = (v) => decodeEntities(str(v).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The RSC flight text of a page: the self.__next_f chunks of an HTML page joined, or the body as is. */
function flightText(body) {
  const b = String(body || '');
  const parts = [];
  for (const m of b.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) {
    try { parts.push(JSON.parse(`"${m[1]}"`)); } catch { /* a chunk that is not a JSON string */ }
  }
  return parts.length ? parts.join('') : b;
}

/** The JSON value after `"key":` in flight text, or null. */
function jsonAfter(s, key) {
  const k = `"${key}":`;
  const i = s.indexOf(k);
  if (i < 0) return null;
  const start = i + k.length;
  const open = s[start];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  for (let j = start; j < s.length; j++) {
    const c = s[j];
    if (inStr) {
      if (c === '\\') j++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        if (c !== close) return null;
        try { return JSON.parse(s.slice(start, j + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/** One list page: {company: {name, logo}, rows, meta}, or null when it is not one. */
function parseList(body) {
  const s = flightText(body);
  const jd = jsonAfter(s, 'jobsData');
  if (!jd || !Array.isArray(jd.data)) return null;
  const cfg = jsonAfter(s, 'pageConfig') || {};
  const title = (String(body || '').match(/<title>([^<]*)<\/title>/) || s.match(/\["\$","title","0",\{"children":"((?:[^"\\]|\\.)*)"\}\]/) || [])[1];
  let name = title || '';
  try { if (!/<title>/.test(String(body || ''))) name = JSON.parse(`"${name}"`); } catch { /* keep as is */ }
  const rows = [];
  for (const j of jd.data) {
    const id = str(j && j.id).trim();
    const handle = (str(j && j.jobAdUrl).match(/\/job\/([a-z0-9]+)\/?$/i) || [])[1];
    if (!/^\d+$/.test(id) || !handle) continue;
    const custom = {};
    for (const c of Array.isArray(j.customFields) ? j.customFields : []) {
      const v = c && c.value;
      if (c && c.label && v != null && v !== '' && typeof v !== 'object') custom[plain(c.label)] = plain(v);
    }
    rows.push({
      id,
      handle,
      title: plain(j.title),
      city: plain(j.cityName) || null,
      positionType: plain(j.positionTypeName) || null,
      publishedAt: j.publishedAt || j.createdAt || null,
      stopped: j.areApplicationsStopped === true,
      custom,
    });
  }
  const meta = jd.meta || {};
  const logo = str(cfg.logoUrl).trim();
  return {
    company: { name: plain(name) || null, logo: /^https?:\/\//.test(logo) ? logo : null },
    rows,
    meta: { total: Number(meta.totalItems) || 0, page: Number(meta.currentPage) || 1, pages: Number(meta.totalPages) || 1 },
  };
}

/** The element that opens at `i` (a `<tag` position), through its matching close tag. */
function element(h, i, tag) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = i;
  let depth = 0;
  let m;
  while ((m = re.exec(h))) {
    if (m[1]) { depth--; if (depth === 0) return h.slice(i, m.index + m[0].length); } else if (!/\/>$/.test(m[0])) depth++;
  }
  return h.slice(i);
}
const inner = (el) => el.replace(/^<[^>]*>/, '').replace(/<\/[a-z]+>\s*$/i, '');

/** Removes every element whose opening tag matches `open` (the whole element, nested ones included). */
function dropElements(h, open, tag) {
  let out = h;
  for (let guard = 0; guard < 500; guard++) {
    const i = out.search(open);
    if (i < 0) break;
    out = out.slice(0, i) + out.slice(i + element(out, i, tag).length);
  }
  return out;
}

/** The job ad's HTML from the /job/show document, without scripts, styles, hidden copies or buttons. */
function parseShow(html) {
  const h = String(html || '');
  let i = h.search(/<div[^>]*\bid=["']jobAdContainer["']/);
  let body;
  if (i >= 0) body = inner(element(h, i, 'div'));
  else if ((i = h.search(/<main\b/)) >= 0) body = inner(element(h, i, 'main'));
  else {
    const m = h.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
    if (!m) return null;
    body = m[1];
  }
  let b = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(link|meta|img|input|source)\b[^>]*>/gi, '');
  b = dropElements(b, /<div\b[^>]*style=["'][^"']*display:\s*none/i, 'div');
  b = dropElements(b, /<div\b[^>]*class=["'][^"']*(?:ja-block-print|social-links-container)/i, 'div');
  // Apply, social, "back to the list" and print links are page furniture, not the ad.
  b = dropElements(b, /<a\b[^>]*(?:itemprop=["']applyUrl["']|class=["'][^"']*(?:apply-button|social-link|back-link)|onclick=|\/candidate\/job\/print\/)/i, 'a');
  // Tags keep no attributes but a link's href.
  b = b.replace(/<([a-z][a-z0-9]*)\b([^>]*)>/gi, (m, tag, attrs) => {
    if (tag.toLowerCase() !== 'a') return `<${tag}>`;
    const href = attrs.match(/\bhref=("[^"]*"|'[^']*')/i);
    return href && /^["']https?:/i.test(href[1]) ? `<a href=${href[1]}>` : '<a>';
  });
  for (let i = 0; i < 4; i++) b = b.replace(/<(div|span|section|p|h[1-6]|li|ul|ol|strong|b|em|i|a|td|tr|table|tbody)>\s*<\/\1>/gi, '');
  b = b.replace(/[ \t]*\n[\s]*/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  return plain(b).length >= 20 ? b : null;
}

/** The JobPosting JSON-LD of a job page, or null. */
function parseJsonLd(html) {
  for (const m of String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const d = JSON.parse(m[1]);
      for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
    } catch { /* not JSON */ }
  }
  return null;
}

/** What the JSON-LD adds: {country, remote, employmentType, datePosted}. */
function ldFacts(ld) {
  if (!ld) return null;
  const locs = Array.isArray(ld.jobLocation) ? ld.jobLocation : [ld.jobLocation].filter(Boolean);
  const countries = [...new Set(locs.map((l) => {
    const a = l && l.address;
    const c = a && typeof a === 'object' ? a.addressCountry : null;
    return str(c && typeof c === 'object' ? c.name : c).trim();
  }).filter(Boolean))];
  return {
    country: countries.length === 1 ? countries[0] : null,
    remote: /telecommute/i.test(str(ld.jobLocationType)),
    employmentType: Array.isArray(ld.employmentType) ? ld.employmentType.join(', ') : str(ld.employmentType) || null,
    datePosted: ld.datePosted || null,
  };
}

// Onlyfy's position types as words normalizeEmploymentType reads. "Part-time / full-time" says both
// and is left out; apprenticeships and the like have no employment type of their own.
const POSITION = {
  'full-time employee': 'Full-time', vollzeit: 'Full-time',
  'part-time employee': 'Part-time', teilzeit: 'Part-time', 'marginal employment': 'Part-time', minijob: 'Part-time',
  intern: 'Internship', 'student intern': 'Internship', praktikum: 'Internship', internship: 'Internship',
  'stand-in / temporary': 'Temporary', 'temporary/seasonal': 'Temporary', aushilfe: 'Temporary',
  freelancer: 'Contract', freelance: 'Contract',
  volunteer: 'Volunteer', ehrenamt: 'Volunteer',
};
const LD_TYPE = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', INTERN: 'Internship', TEMPORARY: 'Temporary', CONTRACTOR: 'Contract', VOLUNTEER: 'Volunteer' };

function employmentOf(row, facts) {
  const p = POSITION[str(row.positionType).toLowerCase()];
  if (p) return p;
  const ld = facts && facts.employmentType;
  return (ld && LD_TYPE[ld.toUpperCase()]) || null;
}

function toJob(row, slug, detail = {}) {
  const facts = detail.facts || null;
  const location = facts && facts.country ? withCountry(row.city, { code: facts.country, name: facts.country }) : row.city;
  return {
    external_id: `onlyfy_${row.id}`,
    title: row.title,
    department: null,
    location: location || null,
    workplace_type: facts && facts.remote ? 'remote' : null,
    employment_type: employmentOf(row, facts),
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: detail.description || null,
    url: jobUrl(slug, row.handle),
    posted_at: row.publishedAt || (facts && facts.datePosted) || null,
    raw_data: {
      job_id: Number(row.id), handle: row.handle, slug, position_type: row.positionType,
      apply_url: `${baseOf(slug)}/application/apply/${row.handle}`,
      custom_fields: Object.keys(row.custom).length ? row.custom : undefined,
    },
  };
}

async function request(url, { rsc = false, retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      const headers = { 'user-agent': UA, accept: rsc ? 'text/x-component' : 'text/html,application/xhtml+xml', 'accept-language': 'en,de;q=0.8' };
      if (rsc) headers.rsc = '1';
      res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(60000) });
    } catch (e) {
      // DNS and connection failures stay transient: local DNS drops look the same as a dead host.
      if (attempt < retries) { await sleep(3000 * attempt); continue; }
      throw new Error(`Onlyfy network error (retry): ${e.message}`);
    }
    const text = await res.text().catch(() => '');
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 5000 * attempt);
      continue;
    }
    return { status: res.status, location: res.headers.get('location') || '', text };
  }
}

// A locale path: /en, /de, /de-at.
const LOCALE_PATH = /^\/([a-z]{2}(?:[-_][a-z]{2})?)\/?(?:\?|$)/i;

/** The board's host slug and locale, from the redirect its root answers with. */
async function entry(slug) {
  let host = slug;
  for (let hop = 0; hop < 4; hop++) {
    const r = await request(`${baseOf(host)}/`);
    if (r.status === 404 || r.status === 410) throw new Error(`Onlyfy HTTP ${r.status} (not found): no career page "${host}"`);
    if (r.status === 200) return { host, locale: 'en' };
    if (r.status < 300 || r.status >= 400) throw new Error(`Onlyfy HTTP ${r.status} on the career page (retry)`);
    const to = new URL(r.location, `${baseOf(host)}/`);
    const moved = to.hostname.match(/^([a-z0-9-]+)\.onlyfy\.jobs$/i);
    if (!moved) throw new Error(`Onlyfy redirect off the board to ${to.hostname} (retry)`);
    const next = moved[1].toLowerCase();
    const locale = (to.pathname.match(LOCALE_PATH) || [])[1];
    if (next === host && locale) return { host, locale };
    if (next === host) throw new Error(`Onlyfy unexpected redirect to ${to.pathname} (retry)`);
    host = next; // renamed: follow to the new subdomain
  }
  throw new Error('Onlyfy too many redirects (retry)');
}

async function listAll(host, entryLocale, opts) {
  let locale = entryLocale;
  const url = (p) => `${baseOf(host)}/${locale}?page=${p}&jobs_per_page=15`;
  let r = await request(url(1));
  // A board that does not offer the language it was sent to 307s to one it does (/en -> /de).
  for (let hop = 0; hop < 2 && r.status >= 300 && r.status < 400; hop++) {
    const to = new URL(r.location, `${baseOf(host)}/`);
    const m = to.pathname.match(LOCALE_PATH);
    if (to.hostname !== `${host}.onlyfy.jobs` || !m || m[1] === locale) break;
    locale = m[1];
    r = await request(url(1));
  }
  if (r.status !== 200) throw new Error(`Onlyfy HTTP ${r.status} on the job list (retry)`);
  const first = parseList(r.text);
  if (!first) throw new Error('Onlyfy unexpected page (retry)');
  const rows = [...first.rows];
  const pages = Math.min(first.meta.pages, MAX_PAGES);
  for (let p = 2; p <= pages; p++) {
    stopIfAborted(opts, 'Onlyfy');
    const rp = await request(url(p), { rsc: true });
    if (rp.status >= 300 && rp.status < 400) break; // past the last page (the list shrank meanwhile)
    if (rp.status !== 200) throw new Error(`Onlyfy HTTP ${rp.status} on list page ${p} (retry)`);
    const page = parseList(rp.text);
    if (!page) throw new Error(`Onlyfy unexpected list page ${p} (retry)`);
    rows.push(...page.rows);
  }
  const seen = new Set();
  const uniq = rows.filter((x) => (seen.has(x.id) ? false : seen.add(x.id)));
  // A list that came back short of its own total (a posting moved between pages) is not a full
  // picture: retrying beats ending the postings that were missed.
  if (first.meta.pages <= MAX_PAGES && uniq.length < first.meta.total - 2) {
    throw new Error(`Onlyfy list read ${uniq.length} of ${first.meta.total} postings (retry)`);
  }
  return { company: first.company, rows: uniq, locale, capped: first.meta.pages > MAX_PAGES };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  stopIfAborted(opts, 'Onlyfy');
  const { host, locale: entryLocale } = await entry(slug);
  const board = await listAll(host, entryLocale, opts);
  const { locale } = board;

  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  let ldTried = 0;
  let ldSeen = false;
  for (const row of board.rows) {
    stopIfAborted(opts, 'Onlyfy');
    if (row.stopped) continue; // applications closed: no longer open to apply
    const key = `onlyfy_${row.id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    const detail = {};
    if (read++ < MAX_DETAILS) {
      const s = await request(showUrl(host, row.handle, locale)).catch(() => null);
      if (s && (s.status === 404 || s.status === 410)) continue; // taken down between the list and the read
      if (s && s.status === 200) detail.description = parseShow(s.text);
      if (ldSeen || ldTried < LD_PROBES) {
        ldTried++;
        const p = await request(`${baseOf(host)}/${locale}/job/${row.handle}`).catch(() => null);
        const ld = p && p.status === 200 ? parseJsonLd(p.text) : null;
        if (ld) { ldSeen = true; detail.facts = ldFacts(ld); }
      }
    }
    jobs.push(toJob(row, host, detail));
  }
  return { jobs, meta: { companyName: board.company.name, logoUrl: board.company.logo, capped: board.capped } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const u = String(url || '');
  let slug;
  try { slug = slugOf(u); } catch { return 'SKIP'; }
  const m = u.match(/\/job\/(?:show\/)?([a-z0-9]+)(?:[/?#]|$)/i);
  if (!m) return 'SKIP';
  const r = await request(showUrl(slug, m[1].toLowerCase()));
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Onlyfy HTTP ${r.status} (retry)`);
  return parseShow(r.text) || 'SKIP';
}

module.exports = {
  fetchJobs, fetchDescription, toJob, slugOf, careerUrl, jobUrl, parseList, parseShow, parseJsonLd, ldFacts, flightText, jsonAfter,
  fetchTimeoutMs, wantsStoredState: true, boardLogo: true,
};
