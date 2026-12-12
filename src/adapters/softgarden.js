// softgarden adapter (German ATS) — every employer has a "Karriere Board" on its own subdomain:
// https://{slug}.softgarden.io/. slug = the subdomain. Postings live at /job/{numericId}/{Title}.
//
// Two listings exist, read 2026-12-08:
//   1. GET https://{slug}.career.softgarden.de/jobs/jobs.feed.json   (the newer career-page product,
//      only some employers: Spielstation, aerofit-loehne, softgarden itself; its llms.txt names this
//      feed as the machine-readable job data and its robots.txt allows everything)
//        -> schema.org DataFeed {numberOfItems, dataFeedElement: [{item: JobPosting {title, url,
//           datePosted, identifier.value (the same numeric id as /job/{id} on softgarden.io),
//           description (HTML, whole), employmentType, hiringOrganization {name, logo},
//           jobLocation.address}}]}: every active posting with its text, in one answer.
//           Spielstation: 53 items, the same 53 ids as its softgarden.io board.
//        -> an employer without the product answers 400 {"errorMessage":"No such client for domain ..."}.
//   2. GET https://{slug}.softgarden.io/  -> 302 /{lang}/vacancies -> HTML (Wicket). Every posting is
//      in the page (paging is client-side; `complete_job_id_list = jobs_selected = [ids]` matches
//      the rows): <div class="matchElement" id="job_id_{id}"> with a title link
//      ../job/{id}/{Title}?jobDbPVId=..&l=de and, depending on the board's columns, a date
//      (dd.mm.yy), a jobcategory, an audience and location-view-item cities. An empty board has
//      no list and no id list, only <div class="no-jobs"> "Keine Stellenanzeigen gefunden" (Halbzeit).
//      GET /job/{id}?l={lang} -> HTML with a JobPosting JSON-LD: description (HTML; the posting
//      body without the employer's intro paragraph), datePosted, employmentType [..], baseSalary
//      (0/0 when unset), hiringOrganization {name, logo}, jobLocation.address.
//      /job/{id} without ?l= 302s to the board's language; a removed posting is 404 there.
// /api/ and /rest/ are disallowed in the softgarden.io robots.txt and are not used.
// So a board costs one request when it has the feed, else two for the list plus one per posting.
// An unknown subdomain answers 404 "Unknown subdomain." Unsolicited-application pseudo-postings
// ("Initiativbewerbung ...", three on STF Gruppe) are dropped by title. Job URLs are always
// https://{slug}.softgarden.io/job/{id}, whichever listing was read, so a posting keeps one URL.
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Posting pages read per board on the HTML path; past that a posting keeps its list row only.
// The set is still whole, so this does not mark the crawl capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.SOFTGARDEN_GAP_MS || 600);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same softgarden app.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// softgarden's own hosts, never an employer board.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'static', 'career', 'jobdb', 'docs', 'help', 'status', 'dev', 'mediaassets', 'pcw-cdn']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.(?:softgarden\.io|career\.softgarden\.de)(?:[/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`softgarden HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.softgarden.io`;
const careerUrl = (slug) => `${baseOf(slug)}/`;
const feedUrl = (slug) => `https://${slug}.career.softgarden.de/jobs/jobs.feed.json`;
const jobUrl = (slug, id) => `${baseOf(slug)}/job/${id}`;

// GET a URL, following softgarden's own redirects. Returns {status, body, url (the final one)}.
async function get(url, accept = 'text/html') {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`softgarden network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const body = res.status === 200 || res.status === 404 ? await res.text() : '';
    return { status: res.status, body, url: res.url || url };
  }
}

const { decodeEntities } = require('./html-entities');
const text = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// "05.12.26" -> "2026-12-05".
function listDate(s) {
  const m = String(s || '').trim().match(/^(\d{2})\.(\d{2})\.(\d{2}|\d{4})$/);
  return m ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2]}-${m[1]}` : null;
}

/** The posting rows of a /vacancies page: [{id, title, date, category, cities[]}], in page order. */
function parseListPage(html) {
  const rows = [];
  const seen = new Set();
  const hits = [...String(html || '').matchAll(/<div class="matchElement" id="job_id_(\d+)">/g)];
  for (let i = 0; i < hits.length; i++) {
    const id = hits[i][1];
    if (seen.has(id)) continue;
    seen.add(id);
    const chunk = html.slice(hits[i].index, i + 1 < hits.length ? hits[i + 1].index : hits[i].index + 8000);
    const title = (chunk.match(/<a\b[^>]*href="[^"]*\/job\/\d+[^"]*"[^>]*>([\s\S]*?)<\/a>/) || [])[1];
    const date = (chunk.match(/class="matchValue date">([^<]*)</) || [])[1];
    const category = (chunk.match(/class="matchValue jobcategory">([^<]*)</) || [])[1];
    const cities = [...new Set([...chunk.matchAll(/class="location-view-item">([^<]*)</g)].map((m) => text(m[1])).filter(Boolean))];
    rows.push({ id, title: text(title), date: listDate(date), category: text(category) || null, cities });
  }
  return rows;
}

/** The ids the page says it lists (complete_job_id_list), or null when the page is not a board. */
function listIds(html) {
  const m = String(html || '').match(/complete_job_id_list\s*=\s*(?:jobs_selected\s*=\s*)?\[([^\]]*)\]/);
  return m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : null;
}

const isEmptyBoard = (html) => /class="job-search-panel"[\s\S]{0,400}?<div class="no-jobs">/.test(String(html || ''));
const isListPage = (html) => listIds(html) !== null || isEmptyBoard(html);

function boardMeta(html) {
  const title = (String(html || '').match(/<title>([\s\S]*?)<\/title>/) || [])[1];
  // "Karriere Board | HOST GmbH" / "Career Board | ..."
  const name = text(title).replace(/^[^|]*\|\s*/, '');
  return { companyName: name || null, logoUrl: null };
}

/** The JobPosting JSON-LD of a posting page, or null. */
function parsePosting(html) {
  for (const m of String(html || '').matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && x['@type'] === 'JobPosting') return x;
  }
  return null;
}

/** The feed's JobPosting items as [{id, posting}], or null when the answer is not the feed. */
function parseFeed(data) {
  if (!data || !Array.isArray(data.dataFeedElement)) return null;
  const out = [];
  for (const e of data.dataFeedElement) {
    const p = e && e.item;
    if (!p) continue;
    const id = String((p.identifier && p.identifier.value) || (String(p.url || '').match(/\/jobs?\/(\d+)/) || [])[1] || '');
    if (/^\d+$/.test(id)) out.push({ id, posting: p });
  }
  return out;
}

// "Initiativbewerbung", "Initiativbewerber (m/w/d)", "Unsolicited application": not a vacancy.
const isUnsolicited = (title) => /initiativbewerb|blindbewerbung|unsolicited application|speculative application|spontaneous application/i.test(String(title || ''));

const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship', VOLUNTEER: 'Volunteer', PER_DIEM: 'Per diem' };
const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

function postingLocation(p) {
  const places = (Array.isArray(p.jobLocation) ? p.jobLocation : [p.jobLocation]).filter(Boolean);
  const out = [...new Set(places.map((pl) => {
    const a = pl.address || {};
    if (typeof a === 'string') return a.trim();
    const country = a.addressCountry && (a.addressCountry.name || a.addressCountry);
    return [a.addressLocality, a.addressRegion, country].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join(', ');
  }).filter(Boolean))];
  return out.length ? out.join(' / ') : null;
}

/**
 * A posting as a job, from its list row and/or its JobPosting (the feed item or the page JSON-LD).
 * @param {{id: string, title?: string, date?: string|null, category?: string|null, cities?: string[]}} row
 * @param {object|null} p the JobPosting
 */
function toJob(row, slug, p) {
  p = p || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const types = (Array.isArray(p.employmentType) ? p.employmentType : [p.employmentType]).filter((t) => t && String(t).toUpperCase() !== 'OTHER');
  const cities = row.cities || [];
  const org = p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? p.hiringOrganization.name.trim() : null;
  return {
    external_id: `softgarden_${row.id}`,
    title: text(p.title) || row.title || '',
    department: row.category || null,
    // A row with several cities is a multi-site posting; the JSON-LD names only one of them.
    location: (cities.length > 1 ? cities.join(' / ') : postingLocation(p) || cities[0]) || null,
    workplace_type: /TELECOMMUTE/i.test(String(p.jobLocationType || '')) ? 'remote' : null,
    employment_type: types.length ? types.map((t) => EMPLOYMENT[String(t).toUpperCase()] || String(t)).join(', ') : null,
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (p.baseSalary && p.baseSalary.currency) || null : null,
    salary_interval: min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || null : null,
    description: (typeof p.description === 'string' && p.description.trim()) || null,
    url: jobUrl(slug, row.id),
    posted_at: p.datePosted || row.date || null,
    raw_data: { id: row.id, slug, hiring_company: org || null, industry: (p.hiringOrganization && p.hiringOrganization.industry) || null },
  };
}

// The career-page feed, or null when this employer has none (or it cannot be read right now).
async function readFeed(slug) {
  const r = await get(feedUrl(slug), 'application/json').catch(() => null);
  if (!r || r.status !== 200) return null;
  let data;
  try { data = JSON.parse(r.body); } catch { return null; }
  return parseFeed(data);
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const feed = await readFeed(slug);
  if (feed) {
    const seen = new Set();
    const jobs = [];
    let org = null;
    for (const { id, posting } of feed) {
      if (seen.has(id) || isUnsolicited(posting.title)) continue;
      seen.add(id);
      org = org || posting.hiringOrganization || null;
      jobs.push(toJob({ id }, slug, posting));
    }
    return { jobs, meta: { companyName: (org && org.name) || null, logoUrl: (org && org.logo) || null, capped: false, source: 'feed' } };
  }

  const r = await get(careerUrl(slug));
  if (r.status === 404) throw new Error('softgarden HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`softgarden HTTP ${r.status} (retry)`);
  if (!isListPage(r.body)) throw new Error('softgarden unexpected page (retry)');
  const ids = listIds(r.body) || [];
  const allRows = parseListPage(r.body);
  const rows = allRows.filter((x) => !isUnsolicited(x.title));
  if (ids.length && !allRows.length) throw new Error('softgarden unexpected page: ids without rows (retry)');
  // The page names every id it lists; rows it shows fewer of were not read, so the set is short.
  const capped = new Set(allRows.map((x) => x.id)).size < new Set(ids).size;
  const lang = (r.url.match(/softgarden\.io\/([a-z]{2})\/vacancies/) || [])[1] || 'de';
  const meta = boardMeta(r.body);
  // A posting already stored with text is not read again; it comes back seen-only.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  const takeOrg = (posting) => {
    if (!posting || !posting.hiringOrganization) return;
    meta.companyName = meta.companyName || posting.hiringOrganization.name || null;
    meta.logoUrl = meta.logoUrl || posting.hiringOrganization.logo || null;
  };
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'softgarden');
    const key = `softgarden_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    if (read++ < MAX_DETAILS) {
      const d = await get(`${jobUrl(slug, rows[i].id)}?l=${lang}`).catch(() => null);
      if (d && d.status === 200) posting = parsePosting(d.body);
    }
    takeOrg(posting);
    jobs.push(toJob(rows[i], slug, posting));
  }
  // The logo is only on posting pages: one is read when the row has none and no page was opened.
  if (opts.needsLogo && !meta.logoUrl && rows.length) {
    stopIfAborted(opts, 'softgarden');
    const d = await get(`${jobUrl(slug, rows[0].id)}?l=${lang}`).catch(() => null);
    if (d && d.status === 200) takeOrg(parsePosting(d.body));
  }
  return { jobs, meta: { companyName: meta.companyName, logoUrl: meta.logoUrl, capped, source: 'html' } };
}

/**
 * Full text of one posting, for the description backfill: its softgarden.io page through the
 * shared queue. Returns the HTML, or 'SKIP' when the posting is gone (404, 410) or has no body.
 * A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9-]+)\.(?:softgarden\.io\/job|career\.softgarden\.de\/jobs)\/(\d+)(?:[/?#]|$)/);
  if (!m || VENDOR_HOSTS.has(m[1])) return 'SKIP';
  const r = await get(jobUrl(m[1], m[2]));
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`softgarden HTTP ${r.status} (retry)`);
  const p = parsePosting(r.body);
  // 'SKIP' retires the job, so a page that is not a posting page at all is retried instead.
  if (!p) throw new Error('softgarden unexpected page (retry)');
  const d = typeof p.description === 'string' ? p.description.trim() : '';
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, feedUrl, parseListPage, listIds, isListPage, parsePosting, parseFeed, boardMeta, isEmptyBoard, isUnsolicited, listDate, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
