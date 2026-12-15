// Factorial adapter (Spanish HR suite used across Europe and Latin America). Every employer's career
// page is on its own subdomain: https://{slug}.factorial.com/ (older links use {slug}.factorialhr.com,
// which 301s there). slug = the subdomain.
//
// Read 2026-12-15 with plain GETs (no cookies, no login); robots.txt allows everything. The pages are
// server-rendered Rails HTML:
//   GET https://{slug}.factorial.com/ -> every published job, grouped under office headings (<h3>):
//     <li class='job-offer-item' data-job-postings-url='https://{slug}.factorial.com/job_posting/{title-slug}-{id}'
//         data-contract-type='indefinite' data-is-remote='false' data-location-key='city:barcelona' ...>
//       title, then two columns: team ("Studio | IT department", may be empty) and workplace
//       ("Onsite", "Presencial", "Remote", "Híbrido"; in the board's language).
//     The company name is the top-bar logo's alt ("{name} logo"); the logo is its src.
//   GET .../job_posting/{title-slug}-{id} -> <h1> title, a facts list (contract "Indefinido", schedule
//     "Jornada completa", pay "€50,000 - €100,000 Annual", location "Yecla, Murcia, España" in the item
//     whose icon span has class self-start, team), and the text in <div class='styledText'> (HTML).
//     A few boards (Factorial's own) also carry a JobPosting JSON-LD with datePosted; most carry none,
//     and no other part of the page or the sitemap gives a posting date (sitemap lastmod is the last
//     edit). Without it posted_at stays null.
// An unknown subdomain answers 404; so does a job that was taken down.
// A board costs one request plus one per posting not yet described.
const { describedSet, stopIfAborted } = require('./stored-state');
const { decodeEntities } = require('./html-entities');
const { normalizeSalaryInterval } = require('../utils/salary');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.FACTORIAL_GAP_MS || 500);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Factorial application.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Factorial's own hosts, never an employer's career page. ("careers" is Factorial's own board and is kept.)
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'apidoc', 'help', 'hr', 'labs', 'assets', 'static', 'cdn', 'status', 'docs', 'blog',
  'academy', 'partners', 'marketplace', 'community', 'developers', 'auth', 'login', 'mail', 'staging', 'demo', 'sandbox', 'eu', 'us']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.(?:factorialhr|factorial)\.com(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Factorial HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.factorial.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;

const str = (v) => (v == null ? '' : String(v));
const plain = (v) => decodeEntities(str(v).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}=(['"])([\\s\\S]*?)\\1`)); return m ? decodeEntities(m[2]) : null; };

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
const inner = (el) => el.replace(/^<[^>]*>/, '').replace(/<\/[a-z0-9]+>$/i, '');

function workplaceOf(label, remoteFlag) {
  const t = String(label || '').toLowerCase();
  if (/h[íi]brid|hybrid/.test(t)) return 'hybrid';
  if (remoteFlag === 'true' || /remot|telet|home.?office|a distancia/.test(t)) return 'remote';
  if (/on.?site|presencial|in.?office|vor ort|sur site|presenziale/.test(t)) return 'onsite';
  return null;
}

/** The career page: {company: {name, logo}, rows: [...]}, or null when it is not one. */
function parseBoard(html) {
  const h = String(html || '');
  if (!/topNav|job-offer-item|job-filters/.test(h)) return null;
  const logoTag = (h.match(/<img[^>]*class=["']topNav__logo["'][^>]*>/) || [''])[0];
  const alt = attr(logoTag, 'alt') || '';
  const name = alt.replace(/\s+logo$/i, '').trim() || plain((h.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/\s+-\s+[^-]*$/, '') || null;
  const rows = [];
  const seen = new Set();
  // Office headings and job rows in page order: a row belongs to the last heading above it.
  const re = /<h3\b[^>]*>([\s\S]*?)<\/h3>|<li\b[^>]*class=['"]job-offer-item[^'"]*['"][^>]*>/g;
  let office = null;
  let m;
  while ((m = re.exec(h))) {
    if (m[1] != null) { office = plain(m[1]) || null; continue; }
    const tag = m[0];
    const url = attr(tag, 'data-job-postings-url') || '';
    const id = (url.match(/\/job_posting\/[^/?#]*?-?(\d+)(?:[/?#]|$)/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const li = element(h, m.index, 'li');
    const title = plain((li.match(/<span[^>]*>\s*<div[^>]*>([\s\S]*?)<\/div>\s*<\/span>/) || [])[1]);
    const cols = [...li.matchAll(/<div class=['"]flex-grow[^'"]*['"]>\s*<div[^>]*>([\s\S]*?)<\/div>/g)].map((c) => plain(c[1]));
    const locKey = attr(tag, 'data-location-key') || '';
    rows.push({
      id,
      path: url.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, ''),
      title,
      team: cols[0] || null,
      workplace: workplaceOf(cols[1], attr(tag, 'data-is-remote')),
      contract: attr(tag, 'data-contract-type') || null,
      office: locKey === 'remote' ? null : office,
    });
  }
  return { company: { name, logo: attr(logoTag, 'src') || null }, rows };
}

const SCHEDULE = /jornada (completa|parcial)|media jornada|full.?time|part.?time|tiempo (completo|parcial)|vollzeit|teilzeit|temps (plein|partiel)|tempo (integral|parcial|pieno)|jornada intensiva/i;
const PAY = /[€$£]|\b(eur|usd|gbp|mxn|brl|cop|clp|ars|pen|chf)\b|\d[\d.,]*\s*(k|mil)?\s*[-–]\s*\d/i;
const CONTRACT = { indefinite: 'Permanent', permanent: 'Permanent', temporary: 'Temporary', fixed_term: 'Temporary', internship: 'Internship', intern: 'Internship', freelance: 'Contract', freelancer: 'Contract', contractor: 'Contract', training: 'Internship' };
const SCHEDULE_EN = (s) => (/parcial|part|teilzeit|partiel/i.test(s) ? 'Part-time' : 'Full-time');
const CURRENCY = { '€': 'EUR', $: 'USD', '£': 'GBP' };

/** "€50,000 - €100,000 Annual" -> {min, max, currency, interval}; nulls when it is not pay. */
function parsePay(s) {
  const t = String(s || '');
  const nums = [...t.matchAll(/(\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(k)?/gi)].map((m) => {
    const n = Number(m[1].replace(/[.,\s]/g, '')) + (m[2] ? Number(`0.${m[2]}`) : 0);
    return m[3] ? n * 1000 : n;
  }).filter((n) => n > 0);
  if (!nums.length) return { min: null, max: null, currency: null, interval: null };
  const sym = (t.match(/[€$£]/) || [])[0];
  const code = (t.match(/\b(EUR|USD|GBP|MXN|BRL|COP|CLP|ARS|PEN|CHF)\b/i) || [])[1];
  const word = (t.match(/\b(annual|anual|year|yearly|año|jahr|month|monthly|mensual|mes|monat|hour|hourly|hora|stunde|week|weekly|day|daily)\w*/i) || [])[1] || '';
  const interval = /annual|anual|year|año|jahr/i.test(word) ? 'year' : /month|mensual|mes|monat/i.test(word) ? 'month'
    : /hour|hora|stunde/i.test(word) ? 'hour' : /week/i.test(word) ? 'week' : /day/i.test(word) ? 'day' : normalizeSalaryInterval(word) || null;
  return { min: Math.min(...nums), max: Math.max(...nums), currency: code ? code.toUpperCase() : CURRENCY[sym] || null, interval };
}

/** The job page: {title, description, location, schedule, contractLabel, pay, postedAt, company}, or null when it is not one. */
function parseJob(html) {
  const h = String(html || '');
  const i = h.search(/<div class=['"]styledText['"]>/);
  const title = plain((h.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/) || [])[1]);
  if (i < 0 && !title) return null;
  const text = i < 0 ? '' : inner(element(h, i)).trim();
  // The facts list (shown twice, for phone and desktop; the first copy is read).
  const facts = [];
  const f = h.search(/block w-full sm:hidden/);
  if (f >= 0) {
    const ul = element(h, h.indexOf('<ul', f), 'ul');
    for (const li of ul.matchAll(/<li\b[^>]*>\s*<span class=['"]([^'"]*)['"]>[\s\S]*?<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/g)) {
      facts.push({ place: /self-start/.test(li[1]), text: plain(li[2]) });
    }
  }
  const place = facts.find((x) => x.place);
  const schedule = facts.find((x) => !x.place && SCHEDULE.test(x.text));
  const pay = facts.find((x) => !x.place && x !== schedule && PAY.test(x.text));
  let ld = null;
  for (const m of h.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try { const d = JSON.parse(m[1]); if (d && d['@type'] === 'JobPosting') { ld = d; break; } } catch { /* not JSON */ }
  }
  return {
    title,
    description: plain(text) ? text : null,
    location: place ? place.text : null,
    schedule: schedule ? schedule.text : null,
    pay: pay ? pay.text : null,
    postedAt: ld && /^\d{4}-\d{2}-\d{2}/.test(str(ld.datePosted)) ? str(ld.datePosted) : null,
  };
}

function toJob(row, slug, job = null) {
  const d = job || {};
  const pay = parsePay(d.pay);
  const types = [CONTRACT[String(row.contract || '').toLowerCase()], d.schedule ? SCHEDULE_EN(d.schedule) : null].filter(Boolean);
  return {
    external_id: `factorial_${row.id}`,
    title: row.title || d.title || '',
    department: row.team || null,
    location: d.location || row.office || (row.workplace === 'remote' ? 'Remote' : null),
    workplace_type: row.workplace || null,
    employment_type: types.length ? [...new Set(types)].join(', ') : null,
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.min ? pay.currency : null,
    salary_interval: pay.min ? pay.interval : null,
    description: d.description || null,
    url: `${baseOf(slug)}${row.path}`,
    posted_at: d.postedAt || null,
    raw_data: { job_id: Number(row.id), slug, contract: row.contract || null, schedule: d.schedule || null, pay: d.pay || null, office: row.office || null },
  };
}

async function request(url, { retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'en;q=0.9,es;q=0.8' },
        signal: AbortSignal.timeout(45000),
      });
    } catch (e) {
      if (attempt < retries) { await sleep(3000 * attempt); continue; }
      throw new Error(`Factorial network error (retry): ${e.message}`);
    }
    const text = await res.text().catch(() => '');
    if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(5000 * attempt); continue; }
    return { status: res.status, url: res.url, text };
  }
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  stopIfAborted(opts, 'Factorial');
  const r = await request(`${baseOf(slug)}/`);
  if (r.status === 404 || r.status === 410) throw new Error(`Factorial HTTP ${r.status} (not found): no career page "${slug}"`);
  if (r.status !== 200) throw new Error(`Factorial HTTP ${r.status} on the career page (retry)`);
  const board = parseBoard(r.text);
  if (!board) throw new Error('Factorial unexpected page (retry)');

  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (const row of board.rows) {
    stopIfAborted(opts, 'Factorial');
    const key = `factorial_${row.id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let job = null;
    if (read++ < MAX_DETAILS) {
      const d = await request(`${baseOf(slug)}${row.path}`).catch(() => null);
      if (d && (d.status === 404 || d.status === 410)) continue; // taken down between the list and the read
      if (d && d.status === 200) job = parseJob(d.text);
    }
    jobs.push(toJob(row, slug, job));
  }
  return { jobs, meta: { companyName: board.company.name, logoUrl: board.company.logo, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const u = String(url || '');
  let slug;
  try { slug = slugOf(u); } catch { return 'SKIP'; }
  const m = u.match(/(\/job_posting\/[^?#]+)/);
  if (!m) return 'SKIP';
  const r = await request(`${baseOf(slug)}${m[1]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Factorial HTTP ${r.status} (retry)`);
  const job = parseJob(r.text);
  if (!job) throw new Error('Factorial unexpected page (retry)');
  return job.description && plain(job.description).length >= 20 ? job.description : 'SKIP';
}

module.exports = {
  fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, parseJob, parsePay, workplaceOf,
  fetchTimeoutMs, wantsStoredState: true, boardLogo: true,
};
