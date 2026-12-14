// First adapter (firststage.co, "First" / First.cx AI hiring platform) — every employer board is its
// own subdomain: https://{slug}.firststage.co/jobs. slug = the subdomain.
// Postings live at /jobs/{id10}/view (id = 10 letters and digits).
//
// Next.js app-router pages, server-rendered; no JSON API was found. Read 2026-12-08:
//   GET /jobs              -> HTML with every open posting in the page (no pager seen; Agility GWG
//       lists 79 on one page). <h2>"N jobs open"</h2>, then groups <h3 id="{group}"> each holding
//       <a target="_top" href="https://{slug}.firststage.co/jobs/{id}/view?layout=list"> rows:
//       a title span and tag spans marked by their icon: lucide-map-pin (location),
//       lucide-briefcase ("full time"), lucide-building ("on-site" | "hybrid" | "remote").
//       The groups are the board's categories when it has any (then the page has
//       /jobs?category=... filter links, and a posting in two categories is listed twice; the
//       catch-all group is "Other"), else its locations. The same rows are repeated in the RSC
//       payload (self.__next_f.push), which is not needed.
//   GET /jobs/{id}/view    -> HTML with a JobPosting JSON-LD: title, description (HTML, whole),
//       datePosted, baseSalary {currency, value {value | minValue/maxValue}} (no unitText; the
//       page shows the unit as "a year" next to the amount), hiringOrganization {name, logo},
//       jobLocation.address (a plain string). A removed posting is HTTP 404.
// An unknown subdomain is HTTP 404 at /jobs ("Page not found"); the bare host 307s to firststage.co.
// A tenant that left the platform is 404 too (wayve, still in search indexes, 2026-12-08).
// So a board costs one request plus one per posting. Caveat: Agility GWG's header said "80 jobs
// open" while the page held 79 distinct postings; the page is all there is to read.
// demo.firststage.co is the vendor's "Acme Limited" demo board and is refused as a slug.
const { decodeEntities } = require('./html-entities');
const { describedSet, stopIfAborted } = require('./stored-state');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
// Posting pages read per board; past that a posting keeps its list row only (title, location, no
// text). The set is still whole, so this does not mark the crawl capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.FIRSTSTAGE_GAP_MS || 600);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same app.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// First's own hosts (and its demo board), never an employer board.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'auth', 'go', 'tr', 'preview', 'demo']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.firststage\.co(?:[/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`First HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.firststage.co`;
const careerUrl = (slug) => `${baseOf(slug)}/jobs`;
const jobUrl = (slug, id) => `${baseOf(slug)}/jobs/${id}/view`;

// GET a page, without following redirects. Returns {status, html, location}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`First network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const html = res.status === 200 ? await res.text() : '';
    return { status: res.status, html, location: res.headers.get('location') || null };
  }
}

const text = (s) => decodeEntities(String(s || '').replace(/<svg[\s\S]*?<\/svg>/g, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
// The rendered page, without the RSC payload scripts that repeat it.
const rendered = (html) => String(html || '').replace(/<script\b[\s\S]*?<\/script>/g, '');

/** The number in the board's "N jobs open" header, or null when the page is not a board. */
function openCount(html) {
  const m = rendered(html).match(/<h2\b[^>]*>\s*(\d+)\s+jobs?\s+open\s*<\/h2>/i);
  return m ? Number(m[1]) : null;
}

const isBoardPage = (html) => openCount(html) !== null;

const WORKPLACE = { 'on-site': 'onsite', onsite: 'onsite', 'on site': 'onsite', hybrid: 'hybrid', remote: 'remote' };

/**
 * The posting rows of a board page, each once, in page order:
 * [{id, title, location, employment, workplace, department}].
 */
function parseBoard(html) {
  const page = rendered(html);
  const byCategory = /href="\/jobs\?category=/.test(page);
  const rows = [];
  const seen = new Set();
  let group = null;
  const re = /<h3\b[^>]*\bid="([^"]*)"[^>]*>|<a\b[^>]*href="https:\/\/[a-z0-9-]+\.firststage\.co\/jobs\/([A-Za-z0-9_-]{6,20})\/view[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  for (let m; (m = re.exec(page));) {
    if (m[1] !== undefined) { group = decodeEntities(m[1]).trim(); continue; }
    const id = m[2];
    if (seen.has(id)) continue;
    seen.add(id);
    const inner = m[3];
    const title = (inner.match(/^\s*<span\b[^>]*>([\s\S]*?)<\/span>/) || [])[1];
    const tag = (icon) => {
      const t = inner.match(new RegExp(`<svg\\b[^>]*class="[^"]*lucide-${icon}[^"]*"[\\s\\S]*?<\\/svg>([\\s\\S]*?)<\\/span>`));
      return t ? text(t[1]) || null : null;
    };
    const workplace = tag('building');
    rows.push({
      id,
      title: text(title),
      location: tag('map-pin') || (!byCategory && group) || null,
      employment: tag('briefcase'),
      workplace: workplace ? WORKPLACE[workplace.toLowerCase()] || null : null,
      department: byCategory && group && !/^other$/i.test(group) ? group : null,
    });
  }
  return rows;
}

function boardMeta(html) {
  const title = (String(html || '').match(/<title>([\s\S]*?)<\/title>/) || [])[1];
  // "Jobs at Agility GWG | First"
  const name = text(title).replace(/\s*\|\s*First(?:Stage)?\s*$/i, '').replace(/^Jobs at\s+/i, '');
  const logo = (String(html || '').match(/\/_next\/image\?url=(https%3A%2F%2F[^&"]*org-logo[^&"]*)/) || [])[1];
  let logoUrl = null;
  try { logoUrl = logo ? decodeURIComponent(logo) : null; } catch { /* keep null */ }
  return { companyName: name || null, logoUrl };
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

/** The pay unit the posting page shows beside the amount ("£45,000 a year"), or null. */
function payInterval(html) {
  const m = rendered(html).match(/<span\b[^>]*>\s*(?:a|an|per)\s+(year|month|week|day|hour)\s*<\/span>/i);
  return m ? m[1].toLowerCase() : null;
}

const INTERVAL = { HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
// "full time" -> "Full-time"
const employmentOf = (s) => (s ? String(s).trim().replace(/^(full|part)[ -]time$/i, (_, a) => `${a}-time`).replace(/^./, (c) => c.toUpperCase()) : null);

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
 * A board row (and its posting's JSON-LD, when it was read) as a job.
 * @param {{id: string, title: string, location: string|null, employment: string|null, workplace: string|null, department: string|null}} row
 * @param {object|null} p the JobPosting JSON-LD
 * @param {string|null} interval the pay unit read off the posting page (payInterval)
 */
function toJob(row, slug, p, interval = null) {
  p = p || {};
  const v = (p.baseSalary && p.baseSalary.value) || {};
  const min = amount(v.minValue) || amount(v.value);
  const max = amount(v.maxValue) || amount(v.value);
  const org = p.hiringOrganization && typeof p.hiringOrganization.name === 'string' ? p.hiringOrganization.name.trim() : null;
  return {
    external_id: `firststage_${row.id}`,
    title: text(p.title) || row.title,
    department: row.department || null,
    location: row.location || postingLocation(p) || null,
    workplace_type: row.workplace || (/TELECOMMUTE/i.test(String(p.jobLocationType || '')) ? 'remote' : null),
    employment_type: employmentOf(row.employment),
    salary_min: min,
    salary_max: max,
    salary_currency: min || max ? (p.baseSalary && p.baseSalary.currency) || p.salaryCurrency || null : null,
    salary_interval: min || max ? INTERVAL[String(v.unitText || '').toUpperCase()] || interval || null : null,
    description: (typeof p.description === 'string' && p.description.trim()) || null,
    url: jobUrl(slug, row.id),
    posted_at: p.datePosted || null,
    raw_data: { id: row.id, slug, hiring_company: org || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await getPage(careerUrl(slug));
  if (r.status === 404) throw new Error('First HTTP 404 (not found)');
  if (r.status !== 200) throw new Error(`First HTTP ${r.status} (retry)`);
  const count = openCount(r.html);
  if (count === null) throw new Error('First unexpected page (retry)');
  const rows = parseBoard(r.html);
  if (count > 0 && !rows.length) throw new Error('First unexpected page: jobs open but no rows (retry)');
  const meta = boardMeta(r.html);
  // The header's count runs one ahead of the rows on some boards (Agility GWG: 80 / 79), so only a
  // real shortfall (more than 2, and more than a tenth) marks the set short.
  const capped = count - rows.length > Math.max(2, Math.ceil(count * 0.1));
  // A posting already stored with text is not read again; it comes back seen-only.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < rows.length; i++) {
    stopIfAborted(opts, 'First');
    const key = `firststage_${rows[i].id}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let posting = null;
    let interval = null;
    if (read++ < MAX_DETAILS) {
      const d = await getPage(jobUrl(slug, rows[i].id)).catch(() => null);
      if (d && d.status === 200) {
        posting = parsePosting(d.html);
        interval = payInterval(d.html);
      }
    }
    jobs.push(toJob(rows[i], slug, posting, interval));
  }
  return { jobs, meta: { companyName: meta.companyName, logoUrl: meta.logoUrl, capped } };
}

/**
 * Full text of one posting, for the description backfill: its page through the shared queue.
 * Returns the HTML, or 'SKIP' when the posting is gone (404, 410, or a redirect off it) or has
 * no body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const m = String(url || '').match(/^https:\/\/([a-z0-9-]+)\.firststage\.co\/jobs\/([A-Za-z0-9_-]{6,20})(?:[/?#]|$)/);
  if (!m || VENDOR_HOSTS.has(m[1])) return 'SKIP';
  const r = await getPage(jobUrl(m[1], m[2]));
  if (r.status === 404 || r.status === 410 || (r.status >= 300 && r.status < 400)) return 'SKIP';
  if (r.status !== 200) throw new Error(`First HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  // 'SKIP' retires the job, so a page that is not a posting page at all is retried instead.
  if (!p) throw new Error('First unexpected page (retry)');
  const d = typeof p.description === 'string' ? p.description.trim() : '';
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, parsePosting, payInterval, openCount, isBoardPage, boardMeta, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
