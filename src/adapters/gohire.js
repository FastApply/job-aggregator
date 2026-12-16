// GoHire adapter — every employer board lives under one host: https://jobs.gohire.io/{name}-{hash}/.
// slug = the 8-character client hash, lowercased ("uwnxgabz"). The name in front of it is decoration:
// /{hash}/, /{HASH}/ and /{anything}-{hash}/ all 301 to the canonical /{name}-{hash}/, so the hash alone
// names a board and one board cannot be stored twice under two spellings.
//
// Read 2026-12-08 with plain GETs (no key, no cookies):
//   GET  /{hash}/                    -> 301 to /{name}-{hash}/ (404 "Page not found" for an unknown hash).
//   GET  /{name}-{hash}/             -> HTML, 10 postings a page: <a class="gohire-job" href=".../{title}-{id}/">
//        with the title, a location ("Remote, Singapore" / "Hybrid Remote, Singapore, Singapore" /
//        "Lagos, Nigeria": the Remote / Hybrid Remote prefix is the only place hybrid is told apart) and
//        "Posted 1 December, 2026". A board with more says "Page 1 of 2, Total 19 jobs"; the pager is a
//        form, so page N is POST page=N to the same URL (stateless, works without a session).
//        An empty board has <div class="jobs-empty"> "We currently have no job openings".
//   GET  /{name}-{hash}/{title}-{id}/ -> HTML with a JobPosting JSON-LD: description (plain HTML),
//        datePosted, employmentType, jobLocation address, jobLocationType TELECOMMUTE, baseSalary
//        (min/max, currency, unitText), hiringOrganization name + logo. Old postings (seen on ones
//        posted 4+ months back) carry NO JSON-LD; the page still shows the text in <div class="jp-text">
//        and a sidebar (Location, Salary "40 - 45 USD Per hour", Job Type, Date Posted "April 15th, 2026").
// So a board costs one request per 10 jobs (plus one for the redirect) and one per job.
//
// There is a JSON list, https://api2.gohire.io/widget-jobs/{hash} (the embed widget's feed, every job in
// one answer, no descriptions), and https://api.gohire.io/get-job-advert?jobId={id} (full text). They
// are NOT used: for a board GoHire has taken down (glass-box-mycijmrz: board and job pages 404) both
// still answered with its 5 postings, so they list jobs nobody can open. The public pages are the truth.
const { decodeEntities } = require('./html-entities');

const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const HOST = 'jobs.gohire.io';
const MAX_PAGES = 60; // 600 jobs
// Posting pages read per board; past that a job keeps its list row only (title, location, date, no text).
const MAX_DETAILS = 300;
const MIN_GAP_MS = Number(process.env.GOHIRE_GAP_MS || 5000);
// The host limits requests per IP: 429 "User <ip> limit exceeded so please wait for 24 hours." (2026-12-11,
// after some 120 requests in an hour at 600 ms). Every request stops until the wait is over; asking again sooner
// is what the host asked us not to do. In CRAWL_LIST since 2026-12-15 on the owner's decision, as its own
// entry (gohire:384) with GOHIRE_GAP_MS=45000 and one board at a time (maxConcurrency below).
const BLOCK_MS = 24 * 60 * 60 * 1000;
// The message carries the end of the wait, so a new crawler process (the start loop restarts it)
// can read it back from companies.error_message instead of asking the host again: each fresh
// process used to spend one request on a host that had already blocked us (2026-12-16).
const blockedMsg = () => `GoHire rate limited: 24 hour wait until ${new Date(blockedUntil).toISOString()} (retry)`;
// Restore a wait recorded by an earlier process; returns the wait's end (ms) when still ahead, else 0.
function restoreBlock(message) {
  const m = String(message || '').match(/GoHire rate limited: 24 hour wait until (\S+) \(retry\)/);
  const until = m ? Date.parse(m[1]) : NaN;
  if (!Number.isFinite(until) || until <= Date.now() || until > Date.now() + BLOCK_MS) return 0;
  blockedUntil = Math.max(blockedUntil, until);
  return blockedUntil;
}
let blockedUntil = 0;
const fetchTimeoutMs = 20 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same host, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// The board segment of a path: "hydra-host-uwnxgabz" or a bare "txlLuwUJ" -> "uwnxgabz" / "txlluwuj".
function hashOf(segment) {
  const m = String(segment || '').toLowerCase().match(/^(?:[a-z0-9-]*-)?([a-z0-9]{8})$/);
  return m ? m[1] : null;
}

function slugOf(slug) {
  let s = String(slug || '').trim();
  const m = s.match(/^(?:https?:\/\/)?jobs\.gohire\.io\/([^/?#]+)/i);
  if (m) s = m[1];
  const hash = hashOf(s);
  if (!hash) throw new Error(`GoHire HTTP 404 (not found): bad slug "${slug}"`);
  return hash;
}

const careerUrl = (slug) => `https://${HOST}/${slug}/`;

// GET (or POST a form), without following redirects. Returns {status, html, location}.
async function getPage(url, form = null) {
  for (let attempt = 1; ; attempt++) {
    if (Date.now() < blockedUntil) throw new Error(blockedMsg());
    await turn();
    if (Date.now() < blockedUntil) throw new Error(blockedMsg());
    let res;
    try {
      const headers = { 'user-agent': UA, accept: 'text/html' };
      if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
      res = await fetch(url, { method: form ? 'POST' : 'GET', headers, body: form || undefined, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`GoHire network error (retry): ${e.message}`);
    }
    if (res.status === 429 && /limit exceeded/i.test(await res.text().catch(() => ''))) {
      blockedUntil = Date.now() + BLOCK_MS;
      throw new Error(blockedMsg());
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const html = res.status === 200 ? await res.text() : '';
    return { status: res.status, html, location: res.headers.get('location') || null };
  }
}

// A redirect that stays on jobs.gohire.io, as an absolute URL; null for anything else.
function sameHostTarget(location, from) {
  try {
    const u = new URL(location, from);
    return u.hostname.toLowerCase() === HOST && u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** "Posted 1 December, 2026" or "September 30th, 2025" -> "2026-12-01"; null when it is not a date. */
function parseDate(s) {
  const t = text(s).toLowerCase();
  const month = MONTHS.findIndex((m) => t.includes(m));
  const day = (t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/) || [])[1];
  const year = (t.match(/\b(20\d{2})\b/) || [])[1];
  if (month < 0 || !day || !year || Number(day) < 1 || Number(day) > 31) return null;
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A row's location as shown: {location, workplace}. "Hybrid Remote, Singapore, Singapore" -> Singapore..., hybrid. */
function rowPlace(s) {
  const t = text(s);
  const m = t.match(/^(Hybrid Remote|Remote)(?:\s*,\s*|$)(.*)$/i);
  if (!m) return { location: t || null, workplace: null };
  // An employer who also typed "Remote" as the city gives "Remote, Remote , United States".
  const rest = m[2].replace(/^(?:remote\s*,\s*)+/i, '').trim();
  return { location: rest && !/^remote$/i.test(rest) ? rest : null, workplace: /^hybrid/i.test(m[1]) ? 'hybrid' : 'remote' };
}

/** The postings of one board page: [{id, url, title, location, workplace, posted}], in page order. */
function parseListPage(html) {
  const rows = [];
  const seen = new Set();
  const parts = html.split(/<a\b(?=[^>]*class="gohire-job")/).slice(1);
  for (const part of parts) {
    const chunk = part.slice(0, part.indexOf('</a>') >= 0 ? part.indexOf('</a>') : 4000);
    const href = (chunk.match(/href="([^"]+)"/) || [])[1] || '';
    const m = href.match(/^https:\/\/jobs\.gohire\.io\/[^/?#]+\/[^/?#]*?-?(\d+)\/?(?:[?#].*)?$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const place = rowPlace((chunk.match(/class="careers-location"[^>]*>([\s\S]*?)<\/p>/) || [])[1]);
    rows.push({
      id: m[1],
      url: href.replace(/[?#].*$/, ''),
      title: text((chunk.match(/<h3[^>]*class="job-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/) || [])[1]),
      location: place.location,
      workplace: place.workplace,
      posted: parseDate((chunk.match(/class="date-posted"[^>]*>([\s\S]*?)<\/p>/) || [])[1]),
    });
  }
  return rows;
}

/** How many pages the board says it has ("Page 1 of 2"); 1 when it has no pager. */
function pageCount(html) {
  const m = html.match(/Page\s*<strong>\d+<\/strong>\s*of\s*<strong>(\d+)<\/strong>/);
  return m ? Number(m[1]) : 1;
}

const isEmptyBoard = (html) => /class="jobs-empty"/.test(html);
const isBoardPage = (html) => /og:site_name" content="GoHire"/.test(html) && (/class="gohire-job"/.test(html) || isEmptyBoard(html));

function boardMeta(html) {
  const title = text((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/^Jobs at\s+/i, '');
  // The employer's uploaded logo; a board without one shows its name in <div class="no-logo">.
  const logo = (html.match(/class="client_logo"[^>]*>\s*<img[^>]*src="([^"]+)"/) || [])[1];
  return { companyName: title || null, logoUrl: logo || null };
}

/** The JobPosting JSON-LD of a posting page, or null (old postings have none). */
function parsePosting(html) {
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
}

const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year', ANNUM: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** The sidebar's pay line: "90000 - 165000 SGD Per annum", "40 - 45 USD Per hour". Free text ("TBD") is no pay. */
function parseSalary(s) {
  const m = text(s).match(/^([\d,]+(?:\.\d+)?)(?:\s*-\s*([\d,]+(?:\.\d+)?))?\s+([A-Z]{3})\b(?:\s+per\s+(\w+))?/i);
  if (!m) return null;
  const min = amount(m[1].replace(/,/g, ''));
  const max = amount((m[2] || m[1]).replace(/,/g, ''));
  if (!min && !max) return null;
  return { min, max, currency: m[3].toUpperCase(), interval: INTERVAL[String(m[4] || '').toUpperCase()] || null };
}

/**
 * What the posting page itself shows, for postings without JSON-LD: the jp-text body and the
 * sidebar's Location / Salary / Job Type / Date Posted.
 */
function pageDetails(html) {
  const item = (label) => {
    const m = html.match(new RegExp(`jp-sidebar-item-title">\\s*${label}\\s*</p>\\s*<p class="jp-sidebar-item-data[^"]*"[^>]*>([\\s\\S]*?)</p>`));
    return m ? text(m[1]) : null;
  };
  let description = null;
  const i = html.indexOf('<div class="jp-text">');
  if (i >= 0) {
    const end = html.indexOf('<div class="jp-btm">', i);
    const body = html.slice(i + '<div class="jp-text">'.length, end >= 0 ? end : undefined).replace(/<\/div>\s*$/, '').trim();
    const inner = body.match(/^<div>([\s\S]*)<\/div>$/);
    description = (inner ? inner[1] : body).trim() || null;
  }
  return { description, location: item('Location'), salary: parseSalary(item('Salary')), type: item('Job Type'), posted: parseDate(item('Date Posted')) };
}

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', VOLUNTEER: 'Volunteer', PER_DIEM: 'Per diem', OTHER: null };

// "Singapore, Singapore, Singapore" (city, region, country of a city-state) reads as "Singapore".
function postingLocation(p) {
  const a = (p.jobLocation && (Array.isArray(p.jobLocation) ? p.jobLocation[0] : p.jobLocation).address) || {};
  const country = a.addressCountry && (a.addressCountry.name || a.addressCountry);
  const parts = [];
  for (const x of [a.addressLocality, a.addressRegion, country]) {
    const v = typeof x === 'string' ? x.trim() : '';
    if (v && !/^remote$/i.test(v) && !parts.some((q) => q.toLowerCase() === v.toLowerCase())) parts.push(v);
  }
  return parts.length ? parts.join(', ') : null;
}

/**
 * A board row (and what its posting page gave) as a job.
 * @param {{id: string, url: string, title: string, location: string|null, workplace: string|null, posted: string|null}} row
 * @param {object|null} p the JobPosting JSON-LD
 * @param {object|null} page pageDetails() of the posting page, used where the JSON-LD has nothing
 */
function toJob(row, slug, p, page = null) {
  p = p || {};
  page = page || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  let min = amount(v.minValue) || amount(v.value);
  let max = amount(v.maxValue) || amount(v.value);
  let currency = min || max ? (p.baseSalary && p.baseSalary.currency) || null : null;
  let interval = min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : null;
  if (!min && !max && page.salary) ({ min, max, currency, interval } = page.salary);
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean)
    .map((t) => (String(t).toUpperCase() in EMPLOYMENT ? EMPLOYMENT[String(t).toUpperCase()] : String(t))).filter(Boolean);
  const remote = /TELECOMMUTE/i.test(String(p.jobLocationType || ''));
  const org = p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? p.hiringOrganization.name.trim() : null;
  return {
    external_id: `gohire_${row.id}`,
    title: row.title || text(p.title),
    department: null,
    location: postingLocation(p) || row.location || page.location || null,
    // The board row is the only place that says hybrid; the JSON-LD calls both kinds TELECOMMUTE.
    workplace_type: row.workplace || (remote ? 'remote' : null),
    employment_type: types.length ? types.join(', ') : page.type || null,
    salary_min: min || null,
    salary_max: max || null,
    salary_currency: currency || null,
    salary_interval: interval || null,
    description: (typeof p.description === 'string' && p.description.trim()) || page.description || null,
    url: row.url,
    posted_at: p.datePosted || row.posted || page.posted || null,
    raw_data: { id: row.id, slug, company: org || null },
  };
}

// The board's first page, following the one redirect from /{hash}/ to its canonical URL.
async function getBoard(slug) {
  let url = careerUrl(slug);
  for (let hop = 0; hop < 3; hop++) {
    const r = await getPage(url);
    if (r.status === 200) return { url, html: r.html };
    if (r.status === 404 || r.status === 410) throw new Error('GoHire HTTP 404 (not found)');
    if (r.status >= 300 && r.status < 400) {
      const to = sameHostTarget(r.location, url);
      // Only a move to the same board (its hash) counts; anything else is not this board's page.
      if (to && hashOf(new URL(to).pathname.split('/')[1]) === slug) { url = to; continue; }
      throw new Error(`GoHire HTTP ${r.status} redirect to ${r.location || 'nowhere'} (retry)`);
    }
    throw new Error(`GoHire HTTP ${r.status} (retry)`);
  }
  throw new Error('GoHire redirect loop (retry)');
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const board = await getBoard(slug);
  if (!isBoardPage(board.html)) throw new Error('GoHire unexpected page (retry)');
  const meta = boardMeta(board.html);
  const rows = [];
  const seen = new Set();
  const add = (html) => {
    const got = parseListPage(html).filter((r) => !seen.has(r.id));
    for (const r of got) { seen.add(r.id); rows.push(r); }
    return got.length;
  };
  add(board.html);
  const pages = pageCount(board.html);
  let capped = false;
  for (let page = 2; page <= pages; page++) {
    if (page > MAX_PAGES) { capped = true; break; }
    const r = await getPage(board.url, `page=${page}&remoteDdValue=all_Id&typeDdValue=0&jobTitleSearched=&cityOrCountrySearched=`);
    if (r.status !== 200) throw new Error(`GoHire HTTP ${r.status} on page ${page} (retry)`);
    if (!isBoardPage(r.html)) throw new Error('GoHire unexpected page (retry)');
    if (!add(r.html)) { capped = true; break; }
  }
  if (!rows.length && !isEmptyBoard(board.html)) throw new Error('GoHire unexpected page (retry)');
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'GoHire');
    const key = `gohire_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    let page = null;
    if (read++ < MAX_DETAILS) {
      const r = await getPage(rows[i].url).catch(() => null);
      if (r && r.status === 200) {
        posting = parsePosting(r.html);
        if (!posting || !posting.description) page = pageDetails(r.html);
      }
    }
    jobs.push(toJob(rows[i], slug, posting, page));
  }
  return { jobs, meta: { companyName: meta.companyName, logoUrl: meta.logoUrl, capped } };
}

/**
 * Full text of one posting, for the description backfill: its page through the shared queue, read
 * as fetchJobs reads it (the JSON-LD text, else the page's own body). Returns the HTML, or 'SKIP'
 * when the posting is gone (404, 410, or a redirect off it) or has no body. A passing fault throws.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/jobs\.gohire\.io\/[^/?#]+\/[^/?#]*?\d+\/?(?:[?#].*)?$/);
  if (!m) return 'SKIP';
  const r = await getPage(String(url).replace(/[?#].*$/, ''));
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`GoHire HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  const d = (p && typeof p.description === 'string' && p.description.trim()) || pageDetails(r.html).description;
  // 'SKIP' retires the job, so a page that is not a posting page at all is retried instead.
  if (!p && !/class="jp-text"/.test(r.html)) throw new Error('GoHire unexpected page (retry)');
  return d && text(d).length >= 20 ? d : 'SKIP';
}

// One board at a time, two per claim (scripts/crawl-companies-local.js reads these): every request
// already waits its turn in one queue above, so more boards at once only time each other out.
const maxConcurrency = 1;
const maxBatch = 2;

module.exports = { restoreBlock, fetchJobs, fetchDescription, toJob, slugOf, careerUrl, hashOf, parseListPage, pageCount, parsePosting, pageDetails, parseSalary, parseDate, rowPlace, boardMeta, isBoardPage, isEmptyBoard, fetchTimeoutMs, wantsStoredState: true, maxConcurrency, maxBatch };
