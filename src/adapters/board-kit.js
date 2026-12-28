'use strict';
// Shared parts for the small career-page adapters added 2026-12-28 (applicantstack, applitrack, apploi,
// geekhunter, gr8people, jobscore, mindsight, peopleadmin, talnet, traffit, workstream): a paced request
// with retries, and readers for the pieces those pages have in common (JSON-LD JobPosting, Next.js
// page data, plain text).
const { decodeEntities } = require('./html-entities');
const { normalizeSalaryInterval } = require('../utils/salary');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const str = (v) => (v == null ? '' : String(v));
const plain = (v) => decodeEntities(str(v).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = str(tag).match(new RegExp(`\\b${name}=(['"])([\\s\\S]*?)\\1`)); return m ? decodeEntities(m[2]) : null; };
/** HTML text worth storing, or null when it says nothing. */
const htmlOrNull = (h) => (plain(h).length >= 20 ? str(h).trim() : null);

/**
 * A request queue for one platform: at most one request every `gapMs` across the whole process, three
 * tries on network errors, 429 and 5xx. A GET unless `body` is given (then a POST of that body).
 * Resolves {status, url, text, headers}; throws only when the network fails every try.
 */
function client(name, gapMs) {
  let nextAt = 0;
  async function turn() {
    const now = Date.now();
    const at = Math.max(now, nextAt);
    nextAt = at + gapMs;
    if (at > now) await sleep(at - now);
  }
  return async function request(url, { headers = {}, retries = 3, body = null, accept = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' } = {}) {
    for (let attempt = 1; ; attempt++) {
      await turn();
      let res;
      try {
        res = await fetch(url, { ...(body == null ? {} : { method: 'POST', body }), headers: { 'user-agent': UA, accept, 'accept-language': 'en;q=0.9', ...headers }, signal: AbortSignal.timeout(45000) });
      } catch (e) {
        if (attempt < retries) { await sleep(gapMs ? 3000 * attempt : 0); continue; }
        throw new Error(`${name} network error (retry): ${e.message}`);
      }
      const text = await res.text().catch(() => '');
      if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(gapMs ? 5000 * attempt : 0); continue; }
      return { status: res.status, url: res.url || url, text, headers: res.headers };
    }
  };
}

/** Throws the adapter's standard errors for a board page that did not come back as 200. */
function mustBeOk(name, r, what) {
  if (r.status === 404 || r.status === 410) throw new Error(`${name} HTTP ${r.status} (not found): no ${what}`);
  if (r.status !== 200) throw new Error(`${name} HTTP ${r.status} on the ${what} (retry)`);
}

/** The first schema.org JobPosting in the page's JSON-LD blocks, or null. */
function ldJobPosting(html) {
  for (const m of str(html).matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let d;
    try { d = JSON.parse(m[1].trim()); } catch { continue; }
    const list = Array.isArray(d) ? d : d && Array.isArray(d['@graph']) ? d['@graph'] : [d];
    for (const o of list) if (o && typeof o === 'object' && [].concat(o['@type']).includes('JobPosting')) return o;
  }
  return null;
}

/** Next.js pages router data: props.pageProps of <script id="__NEXT_DATA__">, or null. */
function nextPageProps(html) {
  const m = str(html).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]).props.pageProps || null; } catch { return null; }
}

const nameOf = (v) => (v && typeof v === 'object' ? str(v.name) : str(v)).trim();

/** "City, Region, Country" for each jobLocation of a JobPosting, joined with "; ". */
function ldLocation(ld) {
  const out = [];
  for (const loc of [].concat((ld && ld.jobLocation) || [])) {
    const a = loc && loc.address;
    const s = typeof a === 'string' ? a.trim()
      : a ? [a.addressLocality, a.addressRegion, a.addressCountry].map(nameOf).filter(Boolean).join(', ') : nameOf(loc);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.join('; ') || null;
}

const TYPE = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', CONTRACT: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', INTERNSHIP: 'Internship', VOLUNTEER: 'Volunteer', PER_DIEM: 'Per diem', OTHER: null };
/** schema.org employmentType (a code or a list of codes) -> "Full-time, Contract", or null. */
function ldEmploymentType(ld) {
  const out = [];
  for (const t of [].concat((ld && ld.employmentType) || [])) {
    const key = str(t).trim().toUpperCase().replace(/[\s-]+/g, '_');
    const v = key in TYPE ? TYPE[key] : str(t).trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out.join(', ') || null;
}

/** baseSalary of a JobPosting -> {min, max, currency, interval}; all null when it carries no amount. */
function ldSalary(ld) {
  const none = { min: null, max: null, currency: null, interval: null };
  const b = ld && ld.baseSalary;
  if (!b || typeof b !== 'object') return none;
  const v = b.value && typeof b.value === 'object' ? b.value : { value: b.value };
  const num = (x) => { const n = Number(str(x).replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
  const min = num(v.minValue) || num(v.value);
  const max = num(v.maxValue) || num(v.value);
  if (!min && !max) return none;
  return { min: min || max, max: max || min, currency: str(b.currency || v.currency).trim().toUpperCase() || null, interval: normalizeSalaryInterval(v.unitText) || null };
}

/** 'remote' | 'hybrid' | 'onsite' | null from any label a board shows (English, Portuguese, Polish, German, Spanish). */
function workplaceOf(label) {
  const t = str(label).toLowerCase();
  if (/h[íiy]brid|hybryd/.test(t)) return 'hybrid';
  if (/remot|zdaln|telecommut|home.?office|work from home|\bwfh\b/.test(t)) return 'remote';
  if (/on.?site|presencial|in.?person|in.?office|stacjonarn|vor ort/.test(t)) return 'onsite';
  return null;
}

/** An ISO timestamp or date as given, when it starts like one; else null. */
const isoOrNull = (v) => (/^\d{4}-\d{2}-\d{2}/.test(str(v)) ? str(v) : null);

/** The fields every JSON-LD-backed posting page gives, ready to spread into a job. */
function ldFields(ld) {
  if (!ld) return {};
  const pay = ldSalary(ld);
  return {
    title: plain(ld.title),
    description: htmlOrNull(decodeEntities(str(ld.description))),
    location: ldLocation(ld),
    employment_type: ldEmploymentType(ld),
    workplace_type: /TELECOMMUTE/i.test(str(ld.jobLocationType)) ? 'remote' : null,
    posted_at: isoOrNull(ld.datePosted),
    salary_min: pay.min, salary_max: pay.max, salary_currency: pay.min ? pay.currency : null, salary_interval: pay.min ? pay.interval : null,
    company: nameOf(ld.hiringOrganization) || null,
  };
}

/** The element starting at `start` (an opening tag of `tag`), up to its balanced closing tag. */
function element(html, start, tag = 'div') {
  const re = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0] === `</${tag}>` ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index + m[0].length);
  }
  return html.slice(start);
}
const inner = (el) => str(el).replace(/^<[^>]*>/, '').replace(/<\/[a-z0-9]+>\s*$/i, '');

const MAX_DETAILS = 400;
/**
 * Turn a board's rows into jobs, reading one posting page for each row not yet stored with text
 * (at most MAX_DETAILS a crawl). `detail(row)` resolves the parsed page, null when it could not be
 * read (the row is kept without text), or 'GONE' when the posting was taken down (the row is dropped).
 * opts.listOnly reads no posting page at all: the rows as listed, for a caller that only counts them.
 */
async function withDetails(name, rows, opts, { keyOf, detail, toJob }) {
  const { describedSet, stopIfAborted } = require('./stored-state');
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (const row of rows) {
    stopIfAborted(opts, name);
    const key = keyOf(row);
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let d = null;
    if (!opts.listOnly && read++ < MAX_DETAILS) d = await detail(row).catch(() => null);
    if (d === 'GONE') continue;
    jobs.push(toJob(row, d));
  }
  return jobs;
}

module.exports = {
  element, inner, withDetails, MAX_DETAILS,
  UA, sleep, str, plain, attr, htmlOrNull, client, mustBeOk, ldJobPosting, nextPageProps, ldLocation, ldEmploymentType,
  ldSalary, ldFields, workplaceOf, isoOrNull, decodeEntities,
};
