// We Recruit adapter (French ATS) — every employer has a career site on one shared host:
// https://careers.werecruit.io/{lang}/{slug}. slug = the path segment after the language.
//
// There is no JSON API, but the career site's "offers" block is fed by JSON written into the page.
// Read 2026-12-08:
//   GET /en/{slug}                -> HTML. Where the home page carries the offers block it has
//       <script> window.allOffers = [ {...}, ... ]; on one line: EVERY open offer (the block pages
//       client-side, offersConfig {count, step}), each {Id (GUID), Slug (its first 6 hex, the tail
//       of the offer URL), Title {"fr-fr": ...}, TitleTranslated (title + " F/H"), Url, Company_Name,
//       Company_LogoUrl, Subsidiary_Name, Holding_Name, Address_City / _Region / _State (country
//       code) / _PostalCode, TypeTranslated ("Permanent contract" / "CDI"), Time (FULL | PARTIAL),
//       PublicationStartDate, DefaultLanguage, Languages}. No description. An empty board has
//       window.allOffers = [];
//   GET /en/{slug}/offers         -> on boards whose home page has no offers block (Or en Cash,
//       58 offers) the block lives on this sub-page, linked from the home page as .../{slug}/offres
//       or .../{slug}/offers. On boards without that sub-page the same URL 302s to /{lang}/Home/Error.
//   GET {offer.Url}               -> HTML: div.description.rich-text holds the whole posting in
//       sections (L'entreprise, Description du poste, Profil recherché) and a "Réf: {GUID}" line.
//       Its JobPosting JSON-LD (script type written "application/ld&#x2B;json") has only the
//       "Description du poste" section (811 of 3,337 characters on the sample), so the page body is
//       read and the JSON-LD is the fallback.
// Languages: /fr/{slug} 302s to /en-gb/{slug} on an English-only board (Idiap) and /en/{slug} 302s
// to /fr/{slug} on a French-only one (OCF), so no one language exists everywhere. This adapter
// always asks in English (/en/...) and follows the redirect; job URLs are the ones the board then
// hands out (/en/{slug}/offers/{title}-{hex6}, or /fr/{slug}/offres/... on a French-only board).
// The offer text itself is in the language the employer wrote it in, whatever the URL language.
// Any title before the -{hex6} resolves (301 to the real one). The "spontaneous application"
// pseudo-offer (spontaneous-application-xxxxxx / candidature-spontanee-xxxxxx) is a plain link on
// the page, never in allOffers, so it is excluded by construction (and by title, to be safe).
// Some boards have no offers block and no sub-page, only the spontaneous-application link: an
// empty board on another template (isOfferlessBoard).
// Unknown slug -> HTTP 404. A removed offer -> HTTP 404. One request per board (two when the offers
// live on the sub-page) plus one per offer.
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const BASE = 'https://careers.werecruit.io';
// Offer pages read per board; past that an offer keeps its list fields only (no text). The set is
// still whole, so this does not mark the crawl capped.
const MAX_DETAILS = 400;
const MIN_GAP_MS = Number(process.env.WERECRUIT_GAP_MS || 600);
const fetchTimeoutMs = 30 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same host.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

const LANG = /^[a-z]{2}(?:-[a-z]{2})?$/;
// Path segments of the site itself, never an employer.
const RESERVED = new Set(['home', 'content', 'bundles', 'en', 'fr']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?careers\.werecruit\.io\/([^?#]*)/);
  if (m) {
    const segs = m[1].split('/').filter(Boolean);
    s = (LANG.test(segs[0] || '') && segs[1] ? segs[1] : segs[0]) || '';
  }
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || RESERVED.has(s)) throw new Error(`We Recruit HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const careerUrl = (slug) => `${BASE}/en/${slug}`;

// GET a page, following the site's own language redirects. Returns {status, html, url (the final one)}.
async function getPage(url) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`We Recruit network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const html = res.status === 200 ? await res.text() : '';
    return { status: res.status, html, url: res.url || url };
  }
}

const isErrorPage = (url) => /\/Home\/Error(?:[/?#]|$)/i.test(String(url || ''));
const decode = (s) => String(s == null ? '' : s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const text = (s) => decode(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** The offers the page was rendered with (window.allOffers), or null when the page has no offers block. */
function parseOffers(html) {
  const m = String(html || '').match(/window\.allOffers\s*=\s*(\[.*\])\s*;?\s*$/m);
  if (!m) return null;
  try {
    const a = JSON.parse(m[1]);
    return Array.isArray(a) ? a : null;
  } catch { return null; }
}

/** The board's own offers sub-page, asked in English, when the home page links one. */
function offersPageUrl(html, slug) {
  const m = String(html || '').match(new RegExp(`href="https://careers\\.werecruit\\.io/[a-z-]+/${slug}/(offers|offres)/?"`, 'i'));
  return m ? `${BASE}/en/${slug}/${m[1].toLowerCase()}` : null;
}

/**
 * A board on the template that has no offers block and no offers sub-page: an empty board. Seen
 * 2026-12-12 on 16 boards, in three forms:
 *   - the only offer link is the spontaneous-application pseudo-offer (naver-france-paris, abc-net…);
 *   - the same, also or only linked by its short form /{lang}/{slug}/{hex6} under a button such
 *     as "Candidature spontanée" or "Submit a spontaneous application" (alprofer, naver-france-paris);
 *   - no offer link at all, on a page that is this board's (its Organization JSON-LD names this
 *     board's URL; groupe-defontaine).
 * A page that links any real offer of this board without an offers block is NOT empty: that would
 * be a layout we cannot read, so fetchJobs keeps failing it for a retry. An empty answer never
 * retires jobs (the absence counter does not read empty crawls), so a wrong "empty" loses nothing.
 */
function isOfferlessBoard(html, slug) {
  const h = String(html || '');
  const re = new RegExp(`<a\\b[^>]*href="(?:https://careers\\.werecruit\\.io)?/[a-z-]+/${slug}/(?:(?:offers|offres)/([^"/?#]*)|([0-9a-f]{6}))/?"[^>]*>([\\s\\S]*?)</a>`, 'gi');
  const links = [...h.matchAll(re)].map((m) => ({ title: m[1] || '', hex: (m[2] || '').toLowerCase(), text: text(m[3]) }));
  if (links.length) {
    const SPONT = /^(?:spontaneous-application|candidature-spontanee)-([0-9a-f]{6})$/i;
    const spontHex = new Set(links.map((l) => (l.title.match(SPONT) || [])[1]).filter(Boolean).map((x) => x.toLowerCase()));
    // A short link is the pseudo-offer when it shares its hex with the long one, or says so
    // ("Candidature spontanée", "Submit a spontaneous application").
    return links.every((l) => SPONT.test(l.title) || (l.hex && (spontHex.has(l.hex) || /spontan(?:eous|[ée]e)/i.test(l.text))));
  }
  const ownUrl = new RegExp(`^https://careers\\.werecruit\\.io/(?:[a-z-]+/)?${slug}/?$`, 'i');
  return ldJson(h).some((x) => x['@type'] === 'Organization' && ownUrl.test(String(x.url || '')));
}

function ldJson(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<script[^>]*type="application\/ld(?:\+|&#x2B;|&#43;)json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    let d;
    try { d = JSON.parse(m[1]); } catch { continue; }
    for (const x of Array.isArray(d) ? d : [d]) if (x && typeof x === 'object') out.push(x);
  }
  return out;
}

/** The JobPosting JSON-LD of an offer page, or null. */
const parsePosting = (html) => ldJson(html).find((x) => x['@type'] === 'JobPosting') || null;

function boardMeta(html) {
  const org = ldJson(html).find((x) => x['@type'] === 'Organization') || {};
  return { companyName: (typeof org.name === 'string' && org.name.trim()) || null, logoUrl: (typeof org.logo === 'string' && org.logo) || null };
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
 * The posting as the page shows it: every section of div.description.rich-text (company, job,
 * profile), without the site's inline styling, the "Réf: {GUID}" line and the wrapper div.
 */
function pageDescription(html) {
  const i = String(html || '').search(/<div class="description rich-text\b/);
  if (i < 0) return null;
  const el = divAt(html, i);
  if (!el) return null;
  const out = el
    .replace(/^<div[^>]*>/, '').replace(/<\/div>$/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<div>\s*<p>\s*R(?:é|&#xE9;|&eacute;)f\s*:[^<]*<\/p>\s*<\/div>/gi, '')
    .replace(/<h2\b[^>]*>\s*/g, '<h2>').replace(/\s*<\/h2>/g, '</h2>')
    .replace(/>\s+</g, '><')
    .trim();
  return text(out) ? out : null;
}

const TIME = { FULL: 'Full-time', PARTIAL: 'Part-time' };
const EMPLOYMENT = { FULL_TIME: 'Full-time', PART_TIME: 'Part-time', CONTRACTOR: 'Contract', TEMPORARY: 'Temporary', INTERN: 'Internship' };
const isSpontaneous = (o) => /spontaneous-application-|candidature-spontanee-/i.test(String((o && o.Url) || ''))
  || /^(candidature spontan[ée]e|spontaneous application)$/i.test(String((o && o.TitleTranslated) || '').trim());

function offerTitle(o) {
  const t = o.Title && typeof o.Title === 'object' ? o.Title[o.DefaultLanguage] || Object.values(o.Title).find((v) => typeof v === 'string' && v.trim()) : o.Title;
  return String(t || o.TitleTranslated || '').replace(/\s+/g, ' ').trim();
}

/**
 * One allOffers entry (and its offer page's text, when it was read) as a job.
 * @param {object} o the allOffers entry
 * @param {string|null} description the page text (pageDescription), else the JSON-LD's
 * @param {object|null} p the offer page's JobPosting JSON-LD
 */
function toJob(o, slug, description = null, p = null) {
  p = p || {};
  const location = [...new Set([o.Address_City, o.Address_Region, o.Address_State].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].join(', ') || null;
  const employment = [o.TypeTranslated, TIME[String(o.Time || '').toUpperCase()] || o.TimeTranslated || EMPLOYMENT[String(p.employmentType || '').toUpperCase()]]
    .filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  return {
    external_id: `werecruit_${String(o.Id).toLowerCase()}`,
    title: offerTitle(o),
    department: null,
    location,
    workplace_type: null,
    employment_type: employment.length ? employment.join(', ') : null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: description || (typeof p.description === 'string' && p.description.trim()) || null,
    url: o.Url || `${BASE}/en/${slug}/offers/x-${o.Slug}`,
    posted_at: o.PublicationStartDate || p.datePosted || null,
    raw_data: {
      id: o.Id, short_id: o.Slug || null, slug, hiring_company: o.Subsidiary_Name || o.Company_Name || null,
      holding: o.Holding_Name || null, language: o.DefaultLanguage || null, postal_code: o.Address_PostalCode || null,
    },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const home = await getPage(careerUrl(slug));
  if (home.status === 404) throw new Error('We Recruit HTTP 404 (not found)');
  if (home.status !== 200) throw new Error(`We Recruit HTTP ${home.status} (retry)`);
  if (isErrorPage(home.url)) throw new Error('We Recruit error page (retry)');
  let offers = parseOffers(home.html);
  if (!offers) {
    const sub = offersPageUrl(home.html, slug);
    if (sub) {
      const r = await getPage(sub);
      if (r.status !== 200 || isErrorPage(r.url)) throw new Error(`We Recruit offers page HTTP ${r.status} (retry)`);
      offers = parseOffers(r.html);
      if (!offers) throw new Error('We Recruit unexpected page: no offers block (retry)');
    } else if (isOfferlessBoard(home.html, slug)) {
      offers = [];
    } else {
      throw new Error('We Recruit unexpected page: no offers block (retry)');
    }
  }
  const meta = boardMeta(home.html);
  const seen = new Set();
  const list = [];
  for (const o of offers) {
    if (!o || !o.Id || seen.has(o.Id) || isSpontaneous(o)) continue;
    seen.add(o.Id);
    list.push(o);
  }
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  for (let i = 0; i < list.length; i++) {
    stopIfAborted(opts, 'We Recruit');
    const o = list[i];
    const key = `werecruit_${String(o.Id).toLowerCase()}`;
    if (described.has(key)) { jobs.push({ external_id: key, seenOnly: true }); continue; }
    let description = null;
    let posting = null;
    if (read++ < MAX_DETAILS && o.Url && /^https:\/\/careers\.werecruit\.io\//.test(o.Url)) {
      const r = await getPage(o.Url).catch(() => null);
      if (r && r.status === 200 && !isErrorPage(r.url)) {
        description = pageDescription(r.html);
        posting = parsePosting(r.html);
      }
    }
    jobs.push(toJob(o, slug, description, posting));
  }
  return {
    jobs,
    meta: { companyName: meta.companyName || (list[0] && (list[0].Holding_Name || list[0].Company_Name)) || null, logoUrl: meta.logoUrl || (list[0] && list[0].Company_LogoUrl) || null, capped: false },
  };
}

/**
 * Full text of one offer, for the description backfill: its page through the shared queue, read
 * as fetchJobs reads it. Returns the HTML, or 'SKIP' when the offer is gone (404, 410) or has no
 * body. A passing fault throws, so the row is tried again next cycle.
 */
async function fetchDescription(url) {
  const u = String(url || '');
  if (!/^https:\/\/careers\.werecruit\.io\/[a-z-]+\/[a-z0-9-]+\/(?:offers|offres)\/[^/?#]*-[0-9a-f]{6}(?:[/?#]|$)/i.test(u)) return 'SKIP';
  const r = await getPage(u);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200 || isErrorPage(r.url)) throw new Error(`We Recruit HTTP ${r.status} (retry)`);
  const p = parsePosting(r.html);
  // 'SKIP' retires the job, so a page that is not an offer page at all is retried instead.
  if (!p && !/class="description rich-text\b/.test(r.html)) throw new Error('We Recruit unexpected page (retry)');
  const d = pageDescription(r.html) || (p && typeof p.description === 'string' ? p.description.trim() : '');
  return d && text(d).length >= 20 ? d : 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseOffers, offersPageUrl, isOfferlessBoard, parsePosting, pageDescription, boardMeta, isSpontaneous, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
