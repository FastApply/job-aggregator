// PageUp (PageUp People) adapter — the classic hosted careers pages on careers.pageuppeople.com.
// A board is one "site" of one PageUp instance in one language:
//   https://careers.pageuppeople.com/{instanceId}/{site}/{locale}/listing/
// slug = "{instanceId}/{site}/{locale}", e.g. "873/cw/en-us" (California State University).
// Some tenants are served on a vanity host instead (https://careersfortify.pageuppeople.com/en/listing/,
// which is instance 689 site "cw"); for those slug = "{host}/{path before /listing}", e.g.
// "careersfortify.pageuppeople.com/en". Only *.pageuppeople.com hosts are taken.
//
// There is no JSON API in use here; the pages are server-rendered. Read 2026-12-08:
//   GET {board}/listing/?page=N&page-items=100 -> HTML. Every posting is an
//       <a class="job-link" href=".../job/{jobId}/{title-slug}">Title</a>, followed (table templates)
//       by <span class="location">, <span class="close-date"><time datetime="ISO">, and a
//       <tr class="summary"> teaser. The same rows are printed twice (a hidden "search results" table
//       and the visible one) and templates differ per tenant (<tr> rows or <li> items, and a second
//       "Read More" job-link), so rows are keyed on jobId. page-items is honoured up to at least 500
//       (default 20); 100 is used. When more remain the page carries
//       <a class="more-link" data-page="N+1" ...>More Jobs <span class="count">left</span></a>;
//       the last page has no more-link. CSU (873/cw/en-us) had 2,553 postings = 26 pages.
//       The page also carries PU.Jobs.source = {"instId":873,"sourcePointer":"cw","language":"en-us",...}.
//   GET {board}/job/{jobId}/{anything} -> HTML: <div id="job-content"> with <h2>title</h2>, "Job no",
//       <span class="work-type">, <span class="location">, <span class="categories">, sometimes a
//       "Department:" line, the posting text in <div id="job-details">, then
//       <span class="open-date"><time datetime> (Advertised) and <span class="close-date">. No JSON-LD.
//       The apply link goes to secure.dc*.pageuppeople.com/apply/... (never opened here).
// Unknown instance -> 404 "Page not found". Unknown site on a real instance -> 302 to the instance's
// default site; a tenant that left for its own domain -> 302 there (399/caw -> careers.thiess.com).
// Both are read as "not found". A closed job -> 301 to .../listing/?jobnotfound=true.
// An empty board prints "No jobs matched your search." Some tenants keep an empty classic board and
// send browsers by script to PageUp's newer career-pages product (901/en/en, Hydro Tasmania ->
// *.careerpages.rec-marketing.dc2.pageuppeople.com); that product is not read by this adapter.
// So a board costs one request per 100 jobs plus one per job (first MAX_DETAILS only).
const { decodeEntities } = require('./html-entities');
const { describedSet, stopIfAborted } = require('./stored-state');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const MAIN_HOST = 'careers.pageuppeople.com';
const PAGE_ITEMS = 100;
const MAX_PAGES = 60; // 6,000 jobs
// Posting pages read per board; past that a job keeps its list row only (title, location, no text).
// The set is still whole, so this does not mark the crawl capped (capped = jobs missing).
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.PAGEUP_GAP_MS || 600);
// The shared queue makes a big board slow (400 postings at 600 ms = 4 min), so the crawler gets a longer limit.
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same PageUp app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// PageUp's own hosts, never an employer board.
const VENDOR_LABELS = new Set(['www', 'secure', 'careers-static', 'static', 'api', 'login', 'admin', 'help', 'support']);
const SEG = '[a-z0-9][a-z0-9_-]{0,39}';
const MAIN_SLUG = new RegExp(`^\\d{1,6}/${SEG}/${SEG}$`);
const VANITY_SLUG = new RegExp(`^[a-z0-9][a-z0-9.-]{0,80}\\.pageuppeople\\.com(?:/${SEG}){1,2}$`);

/**
 * "873/cw/en-us", "careersfortify.pageuppeople.com/en", or any board / job URL of either, as the slug.
 * The path is cut at /listing, /job, /search (and a leading /mob, the mobile alias, is dropped).
 */
function slugOf(raw) {
  const bad = () => new Error(`PageUp HTTP 404 (not found): bad slug "${raw}"`);
  let s = String(raw || '').trim().toLowerCase().replace(/^[^@/]*@/, '').replace(/^https?:\/\//, '').replace(/[?#].*$/, '');
  s = s.replace(/\/(?:listing|job|search)(?:\/.*)?$/, '').replace(/\/+$/, '');
  if (s.startsWith(`${MAIN_HOST}/`)) s = s.slice(MAIN_HOST.length + 1).replace(/^mob\//, '');
  if (MAIN_SLUG.test(s)) return s;
  if (VANITY_SLUG.test(s)) {
    const host = s.split('/')[0];
    if (host === MAIN_HOST || VENDOR_LABELS.has(host.split('.')[0])) throw bad();
    return s;
  }
  throw bad();
}

const isVanity = (slug) => !/^\d/.test(slug);
const baseOf = (slug) => (isVanity(slug) ? `https://${slug}` : `https://${MAIN_HOST}/${slug}`);
const careerUrl = (slug) => `${baseOf(slug)}/listing/`;

// GET a page, without following redirects. Returns {status, html, location}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`PageUp network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    let html = '';
    if (res.status === 200) {
      try { html = await res.text(); } catch (e) { throw new Error(`PageUp network error (retry): ${e.message}`); }
    }
    return { status: res.status, html, location: res.headers.get('location') || null };
  }
}

async function getListPage(slug, page) {
  const r = await getPage(`${baseOf(slug)}/listing/?page=${page}&page-items=${PAGE_ITEMS}`);
  if (r.status === 200) return r.html;
  if (r.status === 404 || r.status === 410) throw new Error('PageUp HTTP 404 (not found)');
  if (r.status >= 300 && r.status < 400) {
    // An unknown site goes to the instance's default site, a departed tenant to its own domain.
    let to = '';
    try { const u = new URL(r.location, baseOf(slug)); to = u.hostname + u.pathname; } catch { /* no location */ }
    throw new Error(`PageUp HTTP 404 (not found): board redirects to ${to || 'nowhere'}`);
  }
  throw new Error(`PageUp HTTP ${r.status} (retry)`);
}

const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The job rows of one list page: [{id, path, title, location, closes_at, summary}], each posting once, in page order. */
function parseListPage(html) {
  const rows = [];
  const byId = new Map();
  const re = /<a\b[^>]*\bhref="([^"]*\/job\/(\d+)(?:\/[^"?#]*)?)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const hits = [...html.matchAll(re)].filter((m) => /\bclass="[^"]*\bjob-link\b/.test(m[0].slice(0, m[0].indexOf('>') + 1)));
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i][2];
    if (byId.has(id)) continue;
    // The row runs from this link to the next posting's link.
    let end = html.length;
    for (let k = i + 1; k < hits.length; k++) if (hits[k][2] !== id) { end = hits[k].index; break; }
    const chunk = html.slice(hits[i].index, Math.min(end, hits[i].index + 8000));
    const loc = (chunk.match(/<span class="location">([\s\S]*?)<\/span>/) || [])[1];
    const closes = (chunk.match(/class="close-date">\s*<time datetime="([^"]+)"/) || [])[1];
    const summary = (chunk.match(/<tr class="summary">\s*<td[^>]*>([\s\S]*?)<\/td>/) || chunk.match(/<\/a>\s*<p>([\s\S]*?)<\/p>/) || [])[1];
    const row = { id, path: decodeEntities(hits[i][1]), title: text(hits[i][3]), location: text(loc) || null, closes_at: closes || null, summary: text(summary) || null };
    byId.set(id, row);
    rows.push(row);
  }
  return rows;
}

/** The next page number when the page has a "More Jobs" link, else null. */
function nextPage(html) {
  const a = (html.match(/<a\b[^>]*class="[^"]*\bmore-link\b[^"]*"[^>]*>/) || [])[0];
  if (!a) return null;
  const n = Number((a.match(/data-page="(\d+)"/) || a.match(/[?&]page=(\d+)/) || [])[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const isListPage = (html) => /id="search-results-content"/.test(html) || /PU\.Jobs\.source\s*=\s*\{[^}]*"action":"Listing"/.test(html);

/** PU.Jobs.source of a page: {instId, site, language} or null. */
function boardSource(html) {
  const m = html.match(/PU\.Jobs\.source\s*=\s*(\{[^}]*\})/);
  if (!m) return null;
  try {
    const d = JSON.parse(m[1]);
    return { instId: d.instId != null ? String(d.instId) : null, site: d.sourcePointer || null, language: d.language || null };
  } catch { return null; }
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
 * A posting page: {title, description (the inside of div#job-details, HTML), posted_at, closes_at,
 * work_type, location, categories, department, apply_url}, or null when the page is not a posting.
 */
function parseJobPage(html) {
  const c = html.indexOf('id="job-content"');
  if (c < 0) return null;
  const d = html.indexOf('<div id="job-details"', c);
  const head = html.slice(c, d < 0 ? c + 6000 : d);
  let description = null;
  if (d >= 0) {
    const el = divAt(html, d);
    if (el) description = el.replace(/^<div\b[^>]*>/, '').replace(/<\/div>$/, '').trim() || null;
  }
  const tail = html.slice(d < 0 ? c : d);
  const span = (cls, src) => text((src.match(new RegExp(`<span class="${cls}[^"]*">([\\s\\S]*?)</span>`)) || [])[1]) || null;
  const apply = (html.slice(c).match(/<a\b[^>]*class="[^"]*\bapply-link\b[^"]*"[^>]*href="([^"]+)"/) || html.slice(c).match(/<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bapply-link\b/) || [])[1];
  return {
    title: text((head.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/) || [])[1]) || null,
    description,
    posted_at: (tail.match(/class="open-date">\s*<time datetime="([^"]+)"/) || [])[1] || null,
    closes_at: (tail.match(/class="close-date">\s*<time datetime="([^"]+)"/) || [])[1] || null,
    work_type: span('work-type', head),
    location: span('location', head),
    categories: span('categories', head),
    department: text((head.match(/<b>\s*Department:\s*<\/b>([\s\S]*?)<br/i) || [])[1]) || null,
    apply_url: apply ? decodeEntities(apply) : null,
  };
}

function workplaceOf(...parts) {
  const s = parts.filter(Boolean).join(' | ');
  if (/\bhybrid\b/i.test(s)) return 'hybrid';
  if (/\b(remote|telecommut\w*|work from home)\b/i.test(s)) return 'remote';
  if (/\bon-?site\b/i.test(s)) return 'onsite';
  return null;
}

/**
 * A list row (and its posting page, when it was read) as a job.
 * @param {{id: string, path?: string, title: string, location: string|null, closes_at?: string|null}} row
 * @param {string} slug
 * @param {string|null} instId the PageUp instance id printed on the page (PU.Jobs.source.instId)
 * @param {object|null} p parseJobPage() of the posting page
 */
function toJob(row, slug, instId, p) {
  p = p || {};
  const base = baseOf(slug);
  const inst = instId || (isVanity(slug) ? slug.split('.')[0] : slug.split('/')[0]);
  let url = `${base}/job/${row.id}`;
  if (row.path) { try { url = new URL(row.path, `${base}/`).href; } catch { /* keep the plain one */ } }
  const location = p.location || row.location || null;
  return {
    external_id: `pageup_${inst}_${row.id}`,
    title: p.title || row.title,
    department: p.department || null,
    location,
    workplace_type: workplaceOf(p.categories, p.work_type, location),
    employment_type: p.work_type || null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: p.description || null,
    url,
    posted_at: p.posted_at || null,
    raw_data: { id: row.id, slug, inst_id: inst, closes_at: p.closes_at || row.closes_at || null, categories: p.categories || null, apply_url: p.apply_url || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  const seen = new Set();
  let source = null;
  let capped = false;
  for (let page = 1, n = 1; ; n++) {
    stopIfAborted(opts, 'PageUp');
    const html = await getListPage(slug, page);
    if (!isListPage(html)) throw new Error('PageUp unexpected page (retry)');
    if (!source) source = boardSource(html);
    const got = parseListPage(html).filter((r) => !seen.has(r.id));
    for (const r of got) { seen.add(r.id); rows.push(r); }
    const next = nextPage(html);
    if (!got.length || !next || next <= page) break;
    if (n >= MAX_PAGES) { capped = true; break; }
    page = next;
  }
  const instId = source && source.instId;
  const inst = instId || (isVanity(slug) ? slug.split('.')[0] : slug.split('/')[0]);
  // A posting already stored with text is not read again; it comes back seen-only. A big board
  // (CSU, 2,553 postings) so gets its next MAX_DETAILS new postings read on each crawl.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'PageUp');
    const key = `pageup_${inst}_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    if (read++ < MAX_DETAILS) {
      const r = await getPage(`${baseOf(slug)}/job/${rows[i].id}`).catch(() => null);
      if (r && r.status === 200) posting = parseJobPage(r.html);
    }
    jobs.push(toJob(rows[i], slug, instId, posting));
  }
  return { jobs, meta: { companyName: null, logoUrl: null, capped } };
}

/**
 * Full text of one posting, for the description backfill (a crawl reads only the first MAX_DETAILS
 * postings of a board). Returns the HTML, or 'SKIP' when the posting is gone (404, 410, or the
 * redirect to the listing) or has no body. A passing fault throws, so the row is tried again.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9.-]+\.pageuppeople\.com)\/((?:[A-Za-z0-9_-]+\/){1,3})job\/(\d+)(?:[/?#]|$)/i);
  if (!m || VENDOR_LABELS.has(m[1].split('.')[0].toLowerCase())) return 'SKIP';
  const r = await getPage(`https://${m[1]}/${m[2]}job/${m[3]}`);
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`PageUp HTTP ${r.status} (retry)`);
  const p = parseJobPage(r.html);
  // 'SKIP' retires the job, so a page that is not a posting page at all is retried instead.
  if (!p) throw new Error('PageUp unexpected page (retry)');
  return p.description && text(p.description).length >= 20 ? p.description : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseListPage, parseJobPage, nextPage, isListPage, boardSource, fetchTimeoutMs, wantsStoredState: true };
