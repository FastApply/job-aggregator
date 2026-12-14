// Paycor Recruiting adapter (formerly Newton Software) — career pages at
// https://recruitingbypaycor.com/career/CareerHome.action?clientId={clientId}. slug = the clientId,
// 32 hex characters. A posting lives at
// https://recruitingbypaycor.com/career/JobIntroduction.action?clientId={clientId}&id={jobId}
// (jobId also 32 hex; the page's own links add &source=&lang=en).
//
// No JSON and no JSON-LD anywhere, only server-rendered HTML. Read 2026-12-08:
//   GET CareerHome.action?clientId=  -> the whole list on one page (no pager seen; the largest
//       board found had 27 postings, and CareerHomeSearch.action?...&showAllJobs=true gave the same
//       27). Inside <table id="gnewtonCareerHome">, in one of two layouts:
//         grouped: <div class="gnewtonCareerGroupHeaderClass">Finance</div> then rows of
//                  div.gnewtonCareerGroupJobTitleClass (the link) + div.gnewtonCareerGroupJobDescriptionClass
//                  ("Berlin, CT"). The column heads say which is which ("Department" / "Location").
//         titles only: <li class="gnewtonJobNode"><a href=...>Title</a></li>
//       An empty board has <tr id="gnewtonNoActiveJobs"> "We do not currently have any open jobs."
//       Employers wrap the list in their own page template, so <title> is theirs (or missing).
//   GET JobIntroduction.action?clientId=&id= -> <table id="gnewtonJobDescription"> with
//       td#gnewtonJobPosition (title), td#gnewtonJobLocationInfo, td#gnewtonJobID (the employer's
//       job number), td#gnewtonJobDescriptionText (the text), td#gnewtonJobPayRange
//       ("$35,000 - $40,000 per year") when the employer shows pay. No posting date. A closed or
//       unknown job id answers HTTP 200 "Sorry, this job is no longer active."
// So a board costs one request plus one per job. An unknown clientId is HTTP 404 ("The Newt
// Strikes Again!"). The old host redirects here: newton.newtonsoftware.com/career/... -> 308 to
// the same path on recruitingbypaycor.com, so slugOf reads those links too.
// robots.txt on recruitingbypaycor.com is "User-agent: * / Disallow: /".
const { decodeEntities } = require('./html-entities');
const { describedSet, stopIfAborted } = require('./stored-state');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const BASE = 'https://recruitingbypaycor.com/career';
// Posting pages read per board; past that a job keeps its list row only (title, maybe place, no text).
// The set is still whole, so this does not mark the crawl capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.PAYCOR_GAP_MS || 750);
// The shared queue makes a big board slow (400 postings at 750 ms = 5 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Paycor app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

const HOSTS = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:recruitingbypaycor\.com|newtonsoftware\.com)\//i;

function slugOf(slug) {
  let s = String(slug || '').trim();
  if (HOSTS.test(s)) s = (s.match(/[?&]clientId=([0-9a-f]+)(?:[&#]|$)/i) || [])[1] || '';
  s = s.toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(s)) throw new Error(`Paycor HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${BASE}/CareerHome.action?clientId=${slugOf(slug)}`;
const jobUrl = (clientId, id) => `${BASE}/JobIntroduction.action?clientId=${clientId}&id=${id}`;

// GET a page, without following redirects. Returns {status, html}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Paycor network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let html = '';
    if (res.status === 200) {
      try { html = await res.text(); } catch (e) { throw new Error(`Paycor network error (retry): ${e.message}`); }
    }
    return { status: res.status, html };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const isListPage = (html) => /id="gnewtonCareerHome"/.test(html);
const isEmptyBoard = (html) => /id="gnewtonNoActiveJobs"/.test(html);

/**
 * The postings of the career page, in page order: [{id, title, department, location}].
 * The grouped layout heads each group with one field and shows the other beside the title; the
 * column heads say which ("Department" over the groups, "Location" beside), so they are read
 * rather than assumed.
 */
function parseListPage(html) {
  const groupLabel = text((html.match(/class="gnewtonSortByJob"[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/) || [])[1]);
  const sideLabel = text((html.match(/class="gnewtonSortByLocationOrDepartment"[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/) || [])[1]);
  const groupIsLocation = /location/i.test(groupLabel) && !/location/i.test(sideLabel);
  const groups = [...html.matchAll(/<div class="gnewtonCareerGroupHeaderClass">([\s\S]*?)<\/div>/g)].map((m) => ({ at: m.index, name: text(m[1]) }));
  const hits = [...html.matchAll(/<a\b[^>]*?href="[^"]*JobIntroduction\.action\?[^"]*?[?&](?:amp;)?id=([0-9a-f]{32})[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];
  const rows = [];
  const seen = new Set();
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i][1].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const end = i + 1 < hits.length ? hits[i + 1].index : html.length;
    const chunk = html.slice(hits[i].index, Math.min(end, hits[i].index + 3000));
    const side = text((chunk.match(/class="gnewtonCareerGroupJobDescriptionClass">([\s\S]*?)<\/div>/) || [])[1]) || null;
    let group = null;
    for (const g of groups) { if (g.at < hits[i].index) group = g.name; else break; }
    rows.push({
      id,
      title: text(hits[i][2]),
      department: (groupIsLocation ? side : group) || null,
      location: (groupIsLocation ? group : side) || null,
    });
  }
  return rows;
}

/** The employer's name off the page <title>, which is the employer's own template: "Careers | Acme" -> "Acme". */
function boardMeta(html) {
  let name = text((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]);
  name = name.replace(/^(?:careers?|jobs?|job (?:opportunities|openings)|employment|current openings)\s*[|\-–:]\s*/i, '')
    .replace(/\s*[|\-–:]\s*(?:careers?|jobs?|job (?:opportunities|openings)|employment)$/i, '').trim();
  if (!name || /^(?:company name|careers?|jobs?|home|paycor recruiting.*)$/i.test(name)) name = null;
  return { companyName: name, logoUrl: null };
}

// The <td ...> element whose opening tag starts at i: its inner HTML, through the matching </td>.
function tdInner(html, i) {
  const re = /<td\b[^>]*>|<\/td>/g;
  re.lastIndex = i;
  let depth = 0;
  let start = -1;
  for (let m; (m = re.exec(html));) {
    if (m[0] === '</td>') depth--; else { if (depth === 0) start = re.lastIndex; depth++; }
    if (depth === 0) return start < 0 ? null : html.slice(start, m.index);
  }
  return null;
}

const cell = (html, id) => {
  const i = html.search(new RegExp(`<td\\b[^>]*\\bid="${id}"`));
  return i < 0 ? null : tdInner(html, i);
};
// A labelled cell's value: "<b>Job Id:</b>&nbsp; 1492" -> "1492".
const labelled = (inner) => text(String(inner || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<b>[\s\S]*?<\/b>/, '')) || null;

const amount = (v) => {
  const n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** "$35,000 - $40,000 per year" -> {min, max, currency, interval}; unreadable -> all null. */
function parsePay(s) {
  s = String(s || '');
  const m = s.match(/\$\s*([\d,]+(?:\.\d+)?)(?:\s*(?:-|–|—|to)\s*\$?\s*([\d,]+(?:\.\d+)?))?/i);
  const min = m ? amount(m[1]) : null;
  if (!min) return { min: null, max: null, currency: null, interval: null };
  const unit = (s.match(/\b(?:per|an?|\/)\s*(hour|day|week|month|year)\b/i) || s.match(/\b(hour|year)ly\b/i) || [])[1];
  return { min, max: (m[2] && amount(m[2])) || min, currency: 'USD', interval: unit ? unit.toLowerCase() : null };
}

/**
 * A posting page: {gone, title, location, jobNumber, payRange, description}. gone = the page
 * says the job is no longer active (HTTP 200).
 */
function parseJobPage(html) {
  if (!/id="gnewtonJobDescription"/.test(html)) {
    return { gone: /id="gnewtonConfirmation"|no longer active/i.test(html), title: null, location: null, jobNumber: null, payRange: null, description: null };
  }
  const places = String(cell(html, 'gnewtonJobLocationInfo') || '').split(/<br\s*\/?>/i).map(text).filter(Boolean);
  const body = (cell(html, 'gnewtonJobDescriptionText') || '').trim().replace(/(?:\s*<br\s*\/?>)+$/i, '');
  return {
    gone: false,
    title: labelled(cell(html, 'gnewtonJobPosition')),
    location: places.length ? [...new Set(places)].join(' / ') : null,
    jobNumber: labelled(cell(html, 'gnewtonJobID')),
    payRange: labelled(cell(html, 'gnewtonJobPayRange')),
    description: text(body).length >= 20 ? body : null,
  };
}

/**
 * A list row (and its posting page, when it was read) as a job.
 * @param {{id: string, title: string, department: string|null, location: string|null}} row
 * @param {object|null} p parseJobPage() of the posting page
 */
function toJob(row, clientId, p) {
  p = p || {};
  const pay = parsePay(p.payRange);
  const location = p.location || row.location || null;
  return {
    external_id: `paycor_${row.id}`,
    title: row.title || p.title || '',
    department: row.department || null,
    location,
    workplace_type: /\bremote\b/i.test(location || '') ? 'remote' : null,
    employment_type: null,
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.currency,
    salary_interval: pay.interval,
    description: p.description || null,
    url: jobUrl(clientId, row.id),
    posted_at: null,
    raw_data: { id: row.id, clientId, job_number: p.jobNumber || null, pay_range: p.payRange || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const clientId = slugOf(rawSlug);
  const r = await getPage(`${BASE}/CareerHome.action?clientId=${clientId}`);
  if (r.status === 404) throw new Error('Paycor HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`Paycor HTTP ${r.status} (retry)`);
  if (!isListPage(r.html)) throw new Error('Paycor unexpected page (retry)');
  const rows = parseListPage(r.html);
  // Neither postings nor the "no open jobs" row: a layout this adapter does not read.
  if (!rows.length && !isEmptyBoard(r.html)) throw new Error('Paycor unexpected page: no jobs and no empty notice (retry)');
  // A posting already stored with text is not read again; it comes back seen-only.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'Paycor');
    const key = `paycor_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let page = null;
    if (read++ < MAX_DETAILS) {
      const d = await getPage(jobUrl(clientId, rows[i].id)).catch(() => null);
      if (d && d.status === 200) page = parseJobPage(d.html);
    }
    jobs.push(toJob(rows[i], clientId, page));
  }
  return { jobs, meta: { ...boardMeta(r.html), capped: false } };
}

/**
 * Full text of one posting, for the description backfill: its page through the shared queue.
 * Returns the HTML, or 'SKIP' when the posting is gone (404, 410, a redirect, or "no longer
 * active") or has no body. A passing fault throws.
 */
async function fetchDescription(url) {
  const s = String(url || '');
  const id = (s.match(/[?&]id=([0-9a-f]{32})(?:[&#]|$)/i) || [])[1];
  let clientId;
  try { clientId = slugOf(s); } catch { return 'SKIP'; }
  if (!id || !/JobIntroduction\.action/i.test(s)) return 'SKIP';
  const r = await getPage(jobUrl(clientId, id.toLowerCase()));
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Paycor HTTP ${r.status} (retry)`);
  const p = parseJobPage(r.html);
  if (p.description) return p.description;
  if (p.gone || /id="gnewtonJobDescription"/.test(r.html)) return 'SKIP';
  throw new Error('Paycor unexpected page (retry)');
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, jobUrl, parseListPage, parseJobPage, parsePay, boardMeta, isListPage, isEmptyBoard, fetchTimeoutMs, wantsStoredState: true };
