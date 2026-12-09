// Freshteam (Freshworks) adapter — every employer board is its own subdomain:
// https://{slug}.freshteam.com/jobs. slug = the subdomain. A posting lives at
// /jobs/{id}/{title-slug}, id a 12-character token ("5AW7l-ytxQl9"); /jobs/{id} alone answers the same page.
//
// Read 2026-12-08 (anblicks-talent 40 jobs, krazybee 84, mhubenterprise 5):
//   GET /jobs            -> server-rendered HTML holding every posting on one page (no pager; the
//       count equals the "#84 Jobs" of og:description). Postings sit under a role heading
//       (<div class="role-title"><h5>Sales ...), the department. Boards are Liquid themes, two seen:
//         current: <a href="/jobs/{id}/{slug}" class="heading" data-portal-location="Bengaluru, India"
//                  data-portal-job-type="2" data-portal-remote-location=false> with div.job-title
//                  and div.location-info ("Bengaluru <br/> Full Time", or "Remote")
//         classic: <a href="/jobs/{id}/{slug}" class="job-title ..."> and <a class="location-info">
//                  ("Dallas, Texas <br/> Full Time")
//   GET /jobs/{id}/{slug} -> HTML. The current theme carries a JobPosting JSON-LD (description as
//       entity-escaped HTML, datePosted "2025-01-25 05:58:15 UTC", employmentType, hiringOrganization,
//       jobLocation address with the city in addressRegion); the classic theme has none, so the text
//       is read from div.job-details-content. og:description reads "Posted by :  {Company} | ...".
// So a board costs one request plus one per job.
// A subdomain nobody owns answers HTTP 200 with a page saying "We couldn't find {host}" (thinkom,
// covalenthq, growmyteam, lemonrecruiting, accoladeconsultants); an empty board (saaslabs) is the
// list page with no posting links; maker answered HTTP 500. An unknown posting is HTTP 404.
// robots.txt allows /jobs and disallows everything else. That rules out the board widget's JSON
// (GET /hire/widgets/jobs.json -> {jobs, branches, job_roles}, every posting with its description
// in one answer), which is why this adapter reads the pages instead.
const { decodeEntities } = require('./html-entities');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Posting pages read per board; past that a job keeps its list row only (title, place, type, no text).
// The set is still whole, so this does not mark the crawl capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.FRESHTEAM_GAP_MS || 750);
// The shared queue makes a big board slow (400 postings at 750 ms = 5 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same Freshteam app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Freshworks' own hosts, never an employer board.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'assets', 'support', 'help', 'blog', 'files', 'accounts', 'login']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.freshteam\.com(?:[:/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Freshteam HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.freshteam.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/jobs`;

// GET a page, without following redirects. Returns {status, html, location}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Freshteam network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let html = '';
    if (res.status === 200) {
      try { html = await res.text(); } catch (e) { throw new Error(`Freshteam network error (retry): ${e.message}`); }
    }
    return { status: res.status, html, location: res.headers.get('location') || null };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The page a subdomain with no Freshteam account answers (HTTP 200): "We couldn't find {host}". */
const isGonePage = (html) => /class="invalid-domain-(?:wrapper|header)"/.test(html) || /We couldn(?:'|&#39;|’)t find\s*<span id="domainname">/.test(html);
const isListPage = (html) => /class="job-role-list"|data-portal-id="jobs_list"|class="job-search-form"|class="no-jobs-found"/.test(html);

/**
 * The postings of the board page, in page order:
 * [{id, path, title, department, location, employment_type, remote}].
 */
function parseListPage(html) {
  // Role headings (the department) by position, so each posting takes the last one above it.
  const roles = [...html.matchAll(/<div class="role-title">[\s\S]{0,400}?<h5[^>]*>\s*([^<]*)/g)].map((m) => ({ at: m.index, name: text(m[1]) }));
  const hits = [...html.matchAll(/<a\b[^>]*?href="(\/jobs\/([A-Za-z0-9_-]{6,40})\/[^"?#]*)[^"]*"[^>]*>/g)];
  const rows = [];
  const seen = new Set();
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i][2];
    if (seen.has(id)) continue;
    seen.add(id);
    // The row runs from this link to the next posting's link.
    let end = html.length;
    for (let k = i + 1; k < hits.length; k++) if (hits[k][2] !== id) { end = hits[k].index; break; }
    const chunk = html.slice(hits[i].index, Math.min(end, hits[i].index + 6000));
    const tag = hits[i][0];
    const title = (chunk.match(/class="job-title[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/) || [])[1];
    const info = (chunk.match(/class="location-info[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/) || [])[1] || '';
    const [place, type] = info.split(/<br\s*\/?>/i).map(text);
    const branch = (tag.match(/data-portal-location="([^"]*)"/) || [])[1];
    const remote = /data-portal-remote-location="?true/.test(tag) || /^remote$/i.test(place || '');
    let role = null;
    for (const r of roles) { if (r.at < hits[i].index) role = r.name; else break; }
    rows.push({
      id,
      path: hits[i][1],
      title: text(title),
      department: role || null,
      location: text(branch) || (place && !/^remote$/i.test(place) ? place : null),
      employment_type: type || null,
      remote,
    });
  }
  return rows;
}

/** The JobPosting JSON-LD of a posting page, or null. */
function parsePosting(html) {
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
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

/**
 * The posting text as the page shows it: the first block of div.job-details-content. The classic
 * theme has no JSON-LD (anblicks-talent, 2026-12-08), only this.
 */
function pageDescription(html) {
  const c = html.search(/<div class="job-details-content\b/);
  if (c < 0) return null;
  const open = html.indexOf('>', c) + 1;
  const first = html.slice(open).search(/\S/);
  if (first < 0 || !html.startsWith('<div', open + first)) return null;
  const out = divAt(html, open + first);
  return out && text(out).length >= 20 ? out.trim() : null;
}

/** The employer's name off a posting page: the JSON-LD's, else og:description "Posted by : {name} |". */
function postingCompany(html, p) {
  const org = p && p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? text(p.hiringOrganization.name) : ''; // "M&#39;Hub"
  if (org) return org;
  const m = html.match(/property="og:description"\s+content="\s*Posted by\s*:\s*([^|"]*)/);
  return (m && text(m[1])) || null;
}

const EMPLOYMENT = { FULL_TIME: 'Full Time', PART_TIME: 'Part Time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship' };

function postingLocation(p) {
  const places = (Array.isArray(p.jobLocation) ? p.jobLocation : [p.jobLocation]).filter(Boolean);
  const out = [...new Set(places.map((pl) => {
    const a = pl.address || {};
    const country = a.addressCountry && (a.addressCountry.name || a.addressCountry);
    return [a.addressLocality, a.addressRegion, country].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join(', ');
  }).filter(Boolean))];
  return out.length ? out.join(' / ') : null;
}

// "2025-01-25 05:58:15 UTC" -> ISO; anything unreadable -> null.
function isoDate(s) {
  if (!s) return null;
  const m = String(s).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*(?:UTC|Z)?$/);
  const d = new Date(m ? `${m[1]}T${m[2]}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * A list row (and its posting's JSON-LD, when it was read) as a job.
 * @param {{id: string, path: string, title: string, department: string|null, location: string|null, employment_type: string|null, remote: boolean}} row
 * @param {object|null} p the JobPosting JSON-LD
 * @param {string|null} pageHtml the posting text read off the page, used when the JSON-LD has none
 */
function toJob(row, slug, p, pageHtml = null) {
  p = p || {};
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter(Boolean);
  const remote = row.remote || String(p.remote) === 'true' || /TELECOMMUTE/i.test(String(p.jobLocationType || ''));
  return {
    external_id: `freshteam_${row.id}`,
    title: row.title || text(p.title),
    department: row.department || null,
    // The list row names the branch ("Bengaluru, India"); the JSON-LD has the same place in parts.
    location: row.location || postingLocation(p) || null,
    workplace_type: remote ? 'remote' : null,
    // The row has the board's own label ("Fixed Term Contract"); the JSON-LD only a schema.org bucket.
    employment_type: row.employment_type || (types.length ? types.map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : null),
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: (p.description ? decodeEntities(p.description).trim() : '') || pageHtml || null,
    url: `${baseOf(slug)}${row.path || `/jobs/${row.id}`}`,
    posted_at: isoDate(p.datePosted),
    raw_data: { id: row.id, slug },
  };
}

async function fetchJobs(rawSlug) {
  const slug = slugOf(rawSlug);
  const r = await getPage(`${baseOf(slug)}/jobs`);
  if (r.status === 404) throw new Error('Freshteam HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`Freshteam HTTP ${r.status} (retry)`);
  if (isGonePage(r.html)) throw new Error('Freshteam HTTP 404 (not found): no such Freshteam account');
  const rows = parseListPage(r.html);
  if (!rows.length && !isListPage(r.html)) throw new Error('Freshteam unexpected page (retry)');
  const jobs = [];
  let companyName = null;
  for (let i = 0; i < rows.length; i++) {
    let posting = null;
    let pageHtml = null;
    if (i < MAX_DETAILS) {
      const d = await getPage(`${baseOf(slug)}${rows[i].path}`).catch(() => null);
      if (d && d.status === 200) {
        posting = parsePosting(d.html);
        if (!posting || !posting.description) pageHtml = pageDescription(d.html);
        if (!companyName) companyName = postingCompany(d.html, posting);
      }
    }
    jobs.push(toJob(rows[i], slug, posting, pageHtml));
  }
  // The board logo is a signed S3 link that expires, so none is passed on.
  return { jobs, meta: { companyName, logoUrl: null, capped: false } };
}

/**
 * Full text of one posting, for the description backfill: its page through the shared queue, read
 * as fetchJobs reads it. Returns the HTML, or 'SKIP' when the posting is gone (404, 410, a
 * redirect, or the account itself is gone) or has no body. A passing fault throws.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9-]+)\.freshteam\.com\/jobs\/([A-Za-z0-9_-]{6,40})(?:[/?#]|$)/);
  if (!m || VENDOR_HOSTS.has(m[1])) return 'SKIP';
  const r = await getPage(String(url).split(/[?#]/)[0]);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`Freshteam HTTP ${r.status} (retry)`);
  if (isGonePage(r.html)) return 'SKIP';
  const p = parsePosting(r.html);
  const d = (p && p.description ? decodeEntities(p.description).trim() : '') || pageDescription(r.html);
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseListPage, parsePosting, pageDescription, postingCompany, isGonePage, isListPage, isoDate, fetchTimeoutMs };
