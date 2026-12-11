// TriNet Hire adapter — every employer board lives on one host:
// https://app.trinethire.com/companies/{id}-{name}/jobs. slug = that "{id}-{name}" path segment
// ("324552-ionna-llc"). Only the leading number is read by TriNet: /companies/324552/jobs and
// /companies/324552-anything/jobs answer the same board, so a bare id is taken as a slug too.
// Postings live at /companies/{slug}/jobs/{jobId}-{title}.
//
// There is no JSON API (/jobs.json answers the same HTML) and no JSON-LD. Read 2026-12-08:
//   GET /companies/{slug}/jobs        -> the career page: <tr class="job"> rows with the posting link,
//       a Type cell and a Location cell (the employer's own location label, e.g. "Remote" or
//       "IONNA LLC-HQ - Raleigh-Durham"). Nothing open: <tr class="no-job"> "Currently no openings
//       available." No pager was seen (largest board read: 18 jobs).
//   GET /companies/{slug}/jobs/embed  -> the embeddable widget: <ul id="jobs-list"> of <li> rows with
//       the link and "Location: {label} - {type}".
//       The two lists are NOT the same set. Synop showed 0 on the career page and 1 in the widget,
//       Curative 14 against 18, IONNA 13 against 12. Each posting page answered 200 with a live
//       apply form either way, so both are read and joined on the job id.
//   GET /companies/{slug}/jobs/{jobId}-{title} -> the posting: <h3 class="job-name">, a
//       <ul class="job-meta"> (map pin "City, ST", Category, Type, Min. Experience, Salary such as
//       "$60,000 - $65,000" or "$15.00 - $25.00 per hour") and the text in
//       <div class="job-descr content">. No posted date anywhere, so posted_at is null.
// So a board costs two requests plus one per job. Unknown company or job -> 404 "404 (Page Not
// Found)". A job id under another company's slug is 404, so job ids are read as global.
// The host sits behind Cloudflare but answers plain requests; nothing here works around a
// challenge (a challenge page is thrown as "(retry)"). Logos are signed S3 links that expire in
// an hour, so none is returned.
const { decodeEntities } = require('./html-entities');

const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const HOST = 'https://app.trinethire.com';
// Posting pages read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.TRINET_GAP_MS || 750);
// The shared queue makes a big board slow (400 postings at 750 ms = 5 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same TriNet host, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?app\.trinethire\.com\/companies\/([^/?#]+)/);
  if (m) s = m[1];
  if (!/^[1-9]\d{0,11}(?:-[a-z0-9_-]{1,120})?$/.test(s)) throw new Error(`TriNet HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const boardUrl = (slug) => `${HOST}/companies/${slug}/jobs`;
const careerUrl = (slug) => boardUrl(slugOf(slug));

// GET a page, without following redirects. Returns {status, html}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`TriNet network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    return { status: res.status, html: res.status === 200 ? await res.text() : '' };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const JOB_HREF = /href="\/companies\/[^/"]+\/jobs\/(\d+)(-[^"/?#]*)?(?:\?[^"]*)?"/;

/** The job rows of the career page: [{id, path, title, type, location}], in page order. */
function parseListPage(html) {
  const rows = [];
  const seen = new Set();
  for (const m of html.matchAll(/<tr class="job"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const a = m[1].match(JOB_HREF);
    if (!a || seen.has(a[1])) continue;
    seen.add(a[1]);
    const title = (m[1].match(/<a\b[^>]*>([\s\S]*?)<\/a>/) || [])[1];
    const type = (m[1].match(/<td class="type">([\s\S]*?)<\/td>/) || [])[1];
    const loc = (m[1].match(/<td class="location">([\s\S]*?)<\/td>/) || [])[1];
    rows.push({ id: a[1], path: `${a[1]}${a[2] || ''}`, title: text(title), type: text(type) || null, location: text(loc) || null });
  }
  return rows;
}

/** The job rows of the embed widget, same shape. "Location: {label} - {type}" is split on its last " - ". */
function parseEmbedPage(html) {
  const rows = [];
  const seen = new Set();
  const start = html.indexOf('id="jobs-list"');
  if (start < 0) return rows;
  for (const m of html.slice(start).matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)) {
    const a = m[1].match(JOB_HREF);
    if (!a || seen.has(a[1])) continue;
    seen.add(a[1]);
    const title = (m[1].match(/<a\b[^>]*>([\s\S]*?)<\/a>/) || [])[1];
    const line = text((m[1].match(/<p>([\s\S]*?)<\/p>/) || [])[1]).replace(/^Location:\s*/i, '');
    const cut = line.lastIndexOf(' - ');
    rows.push({
      id: a[1], path: `${a[1]}${a[2] || ''}`, title: text(title),
      type: (cut >= 0 ? line.slice(cut + 3).trim() : '') || null,
      location: (cut >= 0 ? line.slice(0, cut).trim() : line) || null,
    });
  }
  return rows;
}

const isListPage = (html) => /<body class="career_site index"/.test(html) && /<table[^>]*\bjob-list\b/.test(html);
const isEmptyList = (html) => /<tr class="no-job"/.test(html);
// With nothing open the widget has no list, only "There are currently no open jobs available."
const isEmbedPage = (html) => /id="jobs-list"/.test(html) || /<body class=['"]career_site embed_jobs['"]/.test(html);

function boardMeta(html) {
  const title = text((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/^(?:Careers at|Open Jobs \|)\s*/i, '');
  return { companyName: title || null, logoUrl: null };
}

// The <div ...> element that starts at i, through its matching </div>.
function divAt(html, i) {
  const re = /<div\b|<\/div>/g;
  re.lastIndex = i;
  let depth = 0;
  for (let m; (m = re.exec(html));) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(i, re.lastIndex);
  }
  return null;
}

/** "$60,000 - $65,000", "$15.00 - $25.00 per hour", "$90,000" -> {min, max, currency, interval}. */
function parseSalary(s) {
  const t = text(s);
  const nums = [...t.matchAll(/\$\s*([\d,]+(?:\.\d+)?)\s*(k\b)?/gi)].map((m) => Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)).filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return { min: null, max: null, currency: null, interval: null };
  const unit = (t.match(/\b(?:per|an?|\/)\s*(hour|hr|day|week|month|year|yr|annum)\b/i) || t.match(/\b(hourly|daily|weekly|monthly|yearly|annually|annual)\b/i) || [])[1];
  const u = String(unit || '').toLowerCase();
  const interval = /^(hour|hr|hourly)$/.test(u) ? 'hour' : /^(day|daily)$/.test(u) ? 'day' : /^(week|weekly)$/.test(u) ? 'week'
    : /^(month|monthly)$/.test(u) ? 'month' : u ? 'year' : null;
  return { min: Math.min(...nums.slice(0, 2)), max: Math.max(...nums.slice(0, 2)), currency: 'USD', interval };
}

/**
 * A posting page: {title, location, category, type, experience, salary, description}, or null
 * when the page is not a posting.
 */
function parsePosting(html) {
  const name = (html.match(/<h3 class="job-name">([\s\S]*?)<\/h3>/) || [])[1];
  const metaStart = html.indexOf('<ul class="job-meta">');
  if (name === undefined || metaStart < 0) return null;
  const meta = html.slice(metaStart, html.indexOf('</ul>', metaStart));
  const out = { title: text(name), location: null, category: null, type: null, experience: null, salary: null, description: null };
  for (const li of meta.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
    const label = (li[1].match(/<strong>([\s\S]*?)<\/strong>/) || [])[1];
    const value = text(li[1].replace(/<strong>[\s\S]*?<\/strong>/, ''));
    if (label === undefined) { if (/map-pin-icon/.test(li[1])) out.location = value || null; continue; }
    const key = text(label).replace(/:$/, '').toLowerCase();
    if (key === 'category') out.category = value || null;
    else if (key === 'type') out.type = value || null;
    else if (key === 'min. experience') out.experience = value || null;
    else if (key === 'salary') out.salary = value || null;
  }
  const d = html.indexOf('<div class="job-descr content">');
  const div = d >= 0 ? divAt(html, d) : null;
  const body = div ? div.replace(/^<div class="job-descr content">/, '').replace(/<\/div>$/, '').trim() : '';
  out.description = body && text(body).length >= 20 ? body : null;
  return out;
}

/**
 * A list row (and its posting page, when it was read) as a job.
 * @param {{id: string, path: string, title: string, type: string|null, location: string|null}} row
 * @param {object|null} p what parsePosting read
 */
function toJob(row, slug, p) {
  p = p || {};
  const pay = parseSalary(p.salary);
  // The page's map pin is a "City, ST"; the list cell is the employer's own label ("Remote", an office name).
  const location = p.location || row.location || null;
  const remote = /\bremote\b/i.test(`${row.location || ''} ${p.location || ''}`);
  return {
    external_id: `trinet_${row.id}`,
    title: p.title || row.title,
    department: p.category || null,
    location,
    workplace_type: remote ? 'remote' : null,
    employment_type: p.type || row.type || null,
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.currency,
    salary_interval: pay.interval,
    description: p.description || null,
    url: `${boardUrl(slug)}/${row.path}`,
    posted_at: null,
    raw_data: { id: row.id, slug, location_label: row.location || null, experience: p.experience || null, salary_text: p.salary || null },
  };
}

async function getList(slug, suffix) {
  const r = await getPage(`${boardUrl(slug)}${suffix}`);
  if (r.status === 404) throw new Error('TriNet HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`TriNet HTTP ${r.status} (retry)`);
  return r.html;
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const page = await getList(slug, '');
  if (!isListPage(page)) throw new Error('TriNet unexpected page (retry)');
  const rows = parseListPage(page);
  const embed = await getList(slug, '/embed');
  if (!isEmbedPage(embed)) throw new Error('TriNet unexpected embed page (retry)');
  // A career page grouped under section headings can list none of the jobs the widget has (Clinical
  // Genomics); one that shows neither rows, the empty notice nor headings was not understood.
  if (!rows.length && !isEmptyList(page) && !/<tr class="job separator"/.test(page)) throw new Error('TriNet unexpected page (retry)');
  const seen = new Set(rows.map((r) => r.id));
  for (const r of parseEmbedPage(embed)) if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); }

  const jobs = [];
  const described = describedSet(opts);
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'TriNet');
    const key = `trinet_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    if (read++ < MAX_DETAILS) {
      const r = await getPage(`${boardUrl(slug)}/${rows[i].path}`).catch(() => null);
      if (r && r.status === 200) posting = parsePosting(r.html);
    }
    jobs.push(toJob(rows[i], slug, posting));
  }
  return { jobs, meta: { ...boardMeta(page), capped: false } };
}

/**
 * Full text of one posting, for the description backfill. Returns the HTML, or 'SKIP' when the
 * posting is gone (404, 410, or a redirect off it) or has no body. A passing fault throws, so
 * the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/app\.trinethire\.com\/companies\/([^/?#]+)\/jobs\/(\d+[^/?#]*)/);
  if (!m) return 'SKIP';
  const r = await getPage(`${HOST}/companies/${m[1]}/jobs/${m[2]}`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`TriNet HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  if (!p) throw new Error('TriNet unexpected page (retry)');
  return p.description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseListPage, parseEmbedPage, parsePosting, parseSalary, boardMeta, isListPage, isEmptyList, isEmbedPage, fetchTimeoutMs, wantsStoredState: true };
