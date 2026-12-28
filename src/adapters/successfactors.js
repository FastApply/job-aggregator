/**
 * SuccessFactors (SAP) adapter — modern Career Site Builder (CSB) sites.
 *
 * CSB career sites live on each company's own host (jobs.acme.com, careers.acme.com,
 * {tenant}.jobs.hr.cloud.sap, ...) and every one publishes /sitemap.xml. Two shapes:
 *   1. Google-Jobs RSS  (<rss>/<item> with g:location, g:employer, g:id, full description
 *      inline) — no per-job fetch needed.
 *   2. urlset  (<loc> .../job/{id}/ URLs) — fetch each job page and read schema.org
 *      MICRODATA (<meta itemprop="datePosted|hiringOrganization|addressLocality...">) plus
 *      og:title and the jobDisplay description div.
 *
 * `clientname` MUST be the career-site HOST (e.g. "jobs.grainger.com"), NOT a short slug.
 * The old adapter keyed off `career{slug}.successfactors.eu` with slugs that were actually
 * junk subdomain labels ("jobs", "careers"), so it fetched nothing. Company rows now store
 * the host as ats_slug (derived from career_url).
 */
const logger = require('../logger');
const { NAME, countriesFromLocation } = require('../utils/location-countries');
const { US_STATE_CODES } = require('../utils/location-places');
const { isUsPlace } = require('../utils/us-places');
const { parsePostingDate } = require('../utils/taleo-page');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
const DETAIL_BATCH_SIZE = 5;
const MAX_JOBS = 2000; // safety cap per company (avoid pathological detail-fetch storms)

function decodeEntities(s) {
  if (!s) return s;
  return s
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function isoDate(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function jobIdFromUrl(url) {
  if (!url) return null;
  const m = url.match(/\/(\d{4,})\/?(?:[?#].*)?$/);
  return m ? m[1] : url.split('/').filter(Boolean).pop() || null;
}

async function fetchText(url, timeout = 15000) {
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(timeout) });
  return {
    ok: res.ok,
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    text: res.ok ? await res.text() : '',
  };
}

// schema.org microdata: <meta itemprop="X" content="Y"> (either attribute order)
function microdataAttr(html, prop) {
  const m = html.match(new RegExp(`itemprop=["']${prop}["'][^>]*?content=["']([^"']*)["']`, 'i'))
    || html.match(new RegExp(`content=["']([^"']*)["'][^>]*?itemprop=["']${prop}["']`, 'i'));
  return m ? m[1].trim() : null;
}

function metaProperty(html, prop) {
  const m = html.match(new RegExp(`property=["']${prop}["'][^>]*?content=["']([^"']*)["']`, 'i'))
    || html.match(new RegExp(`content=["']([^"']*)["'][^>]*?property=["']${prop}["']`, 'i'));
  return m ? m[1].trim() : null;
}

function extractJobDisplay(html) {
  const start = html.search(/<div[^>]*class=["'][^"']*\bjobDisplay\b[^"']*["'][^>]*>/i);
  if (start === -1) return null;
  let chunk = html.slice(start, start + 60000);
  const cut = chunk.slice(300).search(/<div[^>]*(id=["']sharingwidget["']|class=["'][^"']*(jobShare|similarJobs|jobFooter|footer)[^"']*["'])/i);
  if (cut > -1) chunk = chunk.slice(0, cut + 300);
  return chunk.trim() || null;
}

const US_STATES = new Set(Object.values(US_STATE_CODES));

/**
 * A career site's one-line place as search reads it: "Budapest, HU, 1133" -> "Budapest, Hungary",
 * "Singapore, SG, 638382" -> "Singapore", "AR" -> "Argentina".
 *
 * Sites that fill no addressLocality/addressRegion/addressCountry write the whole place into
 * itemprop="streetAddress" (Far East Organization, Element Solutions, Janus Henderson, Rogers'
 * German plant, Personal Argentina) or into span.jobGeoLocation (Farmacias San Pablo): the city, a
 * country code and a postcode. The adapter read only the three fields, so 25 of the 35 placeless
 * SuccessFactors rows in a 200-row sample (2026-12-16) had their place on the page. The code is a
 * country's, except a US state's beside one of its towns, or Delaware's beside a 197-199 ZIP.
 */
function placeFromAddressLine(line) {
  const raw = decodeEntities(String(line || '')).replace(/\s+/g, ' ').trim();
  // Postcodes go: "638382", "53511-9554", the Dutch "5692 DC".
  const parts = raw.split(',').map((x) => x.trim()).filter((x) => x && !/^\d[\d -]*$/.test(x) && !/^\d{4} ?[A-Z]{2}$/.test(x));
  if (!parts.length) return null;
  const city = parts.length > 1 ? parts[0] : null;
  const out = [];
  for (const part of parts) {
    let v = part;
    const code = part.toLowerCase() === 'uk' ? 'gb' : part.toLowerCase();
    const usState = /^[A-Za-z]{2}$/.test(part) && US_STATES.has(code)
      && ((city && city !== part && isUsPlace(code, city)) || (code === 'de' && /\b19[789]\d\d\b/.test(raw)));
    if (/^[A-Za-z]{2}$/.test(part) && NAME.has(code) && !usState) v = NAME.get(code);
    if (!out.length || out[out.length - 1].toLowerCase() !== v.toLowerCase()) out.push(v);
  }
  return out.join(', ') || null;
}

const tagText = (s) => decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The posting date the page shows when it carries no datePosted microdata: the "Date:" line of the
 * standard template (p#job-date, "Fecha: 15 dic 2026" on Farmacias San Pablo) or a layout token
 * labelled as the posting date ("Startdatum der Ausschreibung: 16.12.26", UK Münster).
 */
function visibleDate(html) {
  const p = /<p[^>]*(?:id=["']job-date["']|class=["'][^"']*\bjobDate\b[^"']*["'])[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  const lang = (p && /lang=["']([^"']+)["']/i.exec(p[0])?.[1]) || '';
  const order = /^en-us$/i.test(lang) ? 'mdy' : (lang ? 'dmy' : null);
  if (p) {
    const value = tagText(p[1]).replace(/^[^:]{1,40}:\s*/, '');
    const got = parsePostingDate(value, { order });
    if (got) return got;
  }
  const re = /<span[^>]*class=["'][^"']*joblayouttoken-label[^"']*["'][^>]*>([^<]*)<\/span>\s*<span[^>]*>([^<]*)<\/span>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!/posting|posted|ausschreibung|ver[öo]ffentlich|publica|publi[ée]/i.test(m[1])) continue;
    const got = parsePostingDate(tagText(m[2]), { order: 'dmy' });
    if (got) return got;
  }
  return null;
}

async function fetchDetail(url) {
  try {
    const { ok, text } = await fetchText(url, 15000);
    if (!ok) return null;
    return parseDetailPage(text);
  } catch {
    return null;
  }
}

/** A CSB job page as the detail record (title, location, posted_at, ...). Pure. */
function parseDetailPage(text) {
  const rawTitle = metaProperty(text, 'og:title') || (text.match(/<title>([^<]*)<\/title>/i)?.[1] || '');
  const title = rawTitle.replace(/\s*Job Details.*$/i, '').replace(/\s*\|\s*[^|]*$/, '').trim() || null;
  const geo = /<span[^>]*class=["'][^"']*\bjobGeoLocation\b[^"']*["'][^>]*>([^<]*)</i.exec(text)?.[1];
  const location = [microdataAttr(text, 'addressLocality'), microdataAttr(text, 'addressRegion'), microdataAttr(text, 'addressCountry')]
    .filter(Boolean).join(', ')
    || placeFromAddressLine(microdataAttr(text, 'streetAddress'))
    || placeFromAddressLine(geo)
    || null;
  return {
    title,
    location,
    employment_type: microdataAttr(text, 'employmentType'),
    posted_at: isoDate(microdataAttr(text, 'datePosted')) || visibleDate(text),
    company: microdataAttr(text, 'hiringOrganization'),
    description: extractJobDisplay(text),
  };
}

const LOCATION_LINE = /(?:^|\n)\s*(?:job\s+|work\s+|primary\s+)?location\s*:\s*\n?\s*([^\n]{2,80})/i;
// The page's own place fields in another language: Action's Dutch career site writes "Plaats:" (City)
// and "Land/regio:" (Country/Region) with the value on the next line ("Land/regio: \nNL"). Read as no
// place, its "IT Program Manager Supply Chain" went out remote with no location and was applied to
// for a candidate in Virginia (backend pref-match loop, 2026-11-30 18h).
const COUNTRY_FIELD = /(?:^|\n)[ \t]*(?:land\/regio|land\/region|country\/region|pays\/r[ée]gion|pa[íi]s\/regi[óo]n)[ \t]*:\s*([A-Z]{2})[ \t]*(?=\n|$)/i;
const TOWN_FIELD = /(?:^|\n)[ \t]*(?:plaats|ort|standort|ville|ciudad|city)[ \t]*:\s*([^\n:]{2,60}?)[ \t]*(?=\n|$)/i;

const compact = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Where a posting is, when the page carries no address microdata and the feed no g:location: 245
 * of 800 SuccessFactors rows sampled on 2026-10-30 had no location, so a place search could not
 * find them and a remote role read as open anywhere (BCD's "Location: US, Virtual, NOAM" was
 * flagged worldwide). The page's own "Location:" line first, then the URL, which on many career
 * sites is /job/<place>-<title>/<id>/ (careers.ses.com/job/Bucharest-Analyst…).
 */
function locationFallback(description, url, title) {
  const text = String(description || '')
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ');
  const line = LOCATION_LINE.exec(text)?.[1]?.trim();
  if (line && line.split(/\s+/).length <= 8 && !/[.!?]\s/.test(line)) return decodeEntities(line);
  const country = COUNTRY_FIELD.exec(text)?.[1]?.toUpperCase();
  if (country) {
    const town = TOWN_FIELD.exec(text)?.[1]?.trim();
    return decodeEntities(town ? `${town}, ${country}` : country);
  }

  const slug = /\/job\/([^/?#]+)/i.exec(String(url || ''))?.[1];
  if (!slug) return null;
  let words;
  try { words = decodeURIComponent(slug).split('-').filter(Boolean); } catch { return null; }
  const wanted = compact(title);
  if (!wanted) return null;
  // /job/<place>-<title>[-<region>-<postcode>]/<id>/: the title may be followed by the region and
  // postcode ("Petaling-Jaya-Order-Desk,-Assistant-Manager-Sela", "Münster-Assistenzarzt-(gn)-
  // Nuklearmedizin-NW-48149"), which hid the place when only a title at the end was looked for.
  for (let i = 1; i <= Math.min(words.length - 1, 5); i += 1) {
    for (let j = words.length; j > i; j -= 1) {
      if (compact(words.slice(i, j).join(' ')) === wanted) return words.slice(0, i).join(' ');
    }
  }
  return null;
}

/**
 * A feed's g:location as stored. "Beloit, US, 53511-9554", "Plentong, 01, MY, 81750": the trailing
 * postcode hid the country code from search, so a United States or Malaysia search missed them
 * (Kerry, Heineken, 2026-12-16). Rewritten only when that changes what search reads: a location
 * that already names its country stays exactly as the feed wrote it, so a crawl does not re-queue
 * every feed row for indexing.
 */
function feedLocation(raw) {
  if (!raw) return null;
  if (countriesFromLocation(raw).length) return raw;
  const place = placeFromAddressLine(raw);
  return place && countriesFromLocation(place).length ? place : raw;
}

function parseRss(xml) {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const jobs = [];
  for (const [, it] of items) {
    const tag = (t) => { const m = it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? decodeEntities(m[1]).trim() : null; };
    const gtag = (t) => { const m = it.match(new RegExp(`<g:${t}[^>]*>([\\s\\S]*?)</g:${t}>`, 'i')); return m ? decodeEntities(m[1]).trim() : null; };
    const url = tag('link');
    const title = tag('title');
    if (!url || !title) continue;
    jobs.push({
      external_id: `successfactors_${gtag('id') || jobIdFromUrl(url)}`,
      title,
      department: (gtag('job_function') || '').replace(/\s*\(\d+\)\s*$/, '').trim() || null,
      location: feedLocation(gtag('location')) || locationFallback(tag('description'), url, title),
      workplace_type: null,
      employment_type: gtag('employment_type') || null,
      salary_min: null, salary_max: null, salary_currency: null, salary_interval: null,
      description: tag('description') || null,
      url,
      posted_at: isoDate(gtag('date_posted')),
      raw_data: { source: 'rss', company: gtag('employer') || null },
    });
  }
  return jobs;
}

// Follow one level of sitemap-index if the root sitemap only points to sub-sitemaps.
async function collectJobUrls(xml, depth = 0) {
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)].map(m => decodeEntities(m[1]).trim());
  const jobLocs = locs.filter(u => /\/job\//i.test(u));
  if (jobLocs.length || depth > 0) return jobLocs;
  const subSitemaps = locs.filter(u => /\.xml(\?|$)/i.test(u)).slice(0, 25);
  const all = [];
  for (const s of subSitemaps) {
    try {
      const { ok, text } = await fetchText(s, 15000);
      if (ok) all.push(...await collectJobUrls(text, 1));
    } catch { /* skip bad sub-sitemap */ }
    if (all.length >= MAX_JOBS) break;
  }
  return all;
}

/**
 * The older career portal: career5.successfactors.eu/career?company=BoehringerPRD (also on sapsf.eu,
 * sapsf.com, successfactors.com). It has no sitemap and no site of the employer's own, but it answers
 * one XML document with every open job and its full text. Its board is stored as
 * "<portal host>/<company id>"; the company id is case-sensitive, so it is kept as written.
 */
const LEGACY_SLUG = /^(career\d*\.(?:successfactors\.(?:com|eu)|sapsf\.(?:com|eu|cn)))\/([A-Za-z0-9_.$-]+)$/i;

function legacyBoard(clientname) {
  const m = LEGACY_SLUG.exec(String(clientname || '').trim().replace(/^https?:\/\//, ''));
  return m ? { host: m[1].toLowerCase(), company: m[2] } : null;
}

function legacyBoardFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const company = u.searchParams.get('company');
  if (!company || !/^\/careers?$/i.test(u.pathname.replace(/\/+$/, ''))) return null;
  return legacyBoard(`${u.hostname}/${company}`);
}

function legacyCareerUrl(board) {
  return `https://${board.host}/career?company=${encodeURIComponent(board.company)}`;
}

// "12/15/2026" is month/day/year on every portal, whatever the site's language.
function legacyDate(s) {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(s || '');
  if (!m) return isoDate(s);
  const d = new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The fields an employer shows on its portal, as the feed labels them: <label>Country/Area</label>
 * <value>China</value>. Labels are the employer's own words; several values are joined with "|".
 */
function legacyFields(item) {
  const text = (v) => decodeEntities(v.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&nbsp;/g, ' ')).replace(/\s+/g, ' ').trim();
  return [...item.matchAll(/<label>([\s\S]*?)<\/label>\s*<value>([\s\S]*?)<\/value>/g)]
    .map((m) => ({ label: text(m[1]), values: text(m[2]).split('|').map((v) => v.trim()).filter((v) => v && !NO_PLACE.test(v)) }))
    .filter((x) => x.label && x.values.length);
}

const NO_PLACE = /^(?:n\/?a|none|other|national|all|multiple(?: locations)?|(?:other\/)?not applicable|-+)$|\[\[/i;
const NOT_PLACE_LABEL = /relocat|type|categor|arrangement|setting|function|language|remote|hybrid|travel/i;
const PLACE_LABELS = [
  ['city', /\b(?:city|town|ville|ciudad|cidade|stadt)\b/i],
  ['state', /\b(?:state|province|county|provincia|bundesland|kanton)\b/i],
  ['country', /\b(?:country|pays|pa[ií]s|land)\b/i],
  ['place', /\b(?:locations?|ubicaci[oó]n|standorte?|lieu|arbeitsort|einsatzort)\b/i],
];

function placeKind(label) {
  if (NOT_PLACE_LABEL.test(label)) return null;
  // "Country/Area", "Posting Country:State" and "Country or Region" hold a country.
  if (/^(?:\w+ )*country\b/i.test(label)) return 'country';
  return PLACE_LABELS.find(([, re]) => re.test(label))?.[0] || null;
}

/** { location, exact }: exact when the fields name a place finer than a country. */
function placeFromFields(fields) {
  const by = {};
  for (const { label, values } of fields) {
    const kind = placeKind(label);
    if (kind && !by[kind]) by[kind] = values;
  }
  const order = ['city', 'place', 'state', 'country'].filter((k) => by[k]);
  if (!order.length) return { location: null, exact: false };
  // The finest field gives the places; a coarser one is added when it holds for all of them.
  const [finest, ...rest] = order;
  const tail = rest.filter((k) => by[k].length === 1).map((k) => by[k][0]);
  const location = by[finest].slice(0, 10).map((v) => {
    const parts = [v];
    for (const t of tail) if (!parts.some((x) => x.toLowerCase().includes(t.toLowerCase()))) parts.push(t);
    return parts.join(', ');
  }).join('; ');
  return { location, exact: finest !== 'country' };
}

function parseLegacyXml(xml, board) {
  const jobs = [];
  const seen = new Set();
  for (const [, it] of xml.matchAll(/<Job>([\s\S]*?)<\/Job>/g)) {
    const tag = (t) => { const m = it.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : null; };
    const id = tag('ReqId');
    const title = decodeEntities(tag('JobTitle') || '');
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const description = tag('Job-Description') || null;
    const fields = legacyFields(it);
    const place = placeFromFields(fields);
    const url = `${legacyCareerUrl(board)}&career_ns=job_listing&career_job_req_id=${encodeURIComponent(id)}`;
    jobs.push({
      external_id: `successfactors_${board.company}_${id}`,
      title,
      department: null,
      location: place.location || locationFallback((description || '').replace(/\[\[\w*\]\]/g, ' '), url, title),
      workplace_type: null,
      employment_type: null,
      salary_min: null, salary_max: null, salary_currency: null, salary_interval: null,
      description,
      url,
      posted_at: legacyDate(tag('Posted-Date')),
      raw_data: { source: 'legacy-xml', company: null, fields, exact_place: place.exact },
    });
  }
  return jobs;
}

/**
 * For an employer whose feed labels no place (or only a country), and for some no date, the job's own
 * page may have it. "known" holds the feed's labelled values that are not places, to be passed over. The
 * line under the title reads "Requisition ID 136362 - Posted <date> - <field> - <field> ...", where
 * the fields are whatever the employer chose to show (city; or country, region, city, department).
 * A job in several places lists them all in the "More" link beside the first.
 */
function parseLegacyDetail(html, known = [], country = null) {
  const skip = new Set(known.map((v) => v.toLowerCase()));
  const line = /id=['"]postedOnDate['"]><\/b>([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  const clean = (v) => decodeEntities(v.replace(/&nbsp;/g, ' ')).replace(/\s+/g, ' ').trim();
  const many = /handleKeyDown\('span_location_obj',\[([^\]]*)\]/.exec(line)?.[1];
  let location = null;
  if (many) {
    location = [...many.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => clean(m[1].replace(/\\'/g, "'"))).filter(Boolean).join('; ') || null;
  } else {
    // The place fields come first; a department or business unit after them is not part of the place.
    const fields = [];
    for (const [, f] of line.matchAll(/<b>([^<]*)<\/b>/g)) {
      const v = clean(f).replace(/\s*\([^)]*\d[^)]*\)$/, '');
      if (skip.has(v.toLowerCase()) || skip.has(clean(f).toLowerCase())) continue;
      if (/\[\[/.test(v)) continue;   // an unfilled template field
      if (!v || v.length > 40 || /[&/]|\d{3}/.test(v)) break;
      if (!fields.includes(v)) fields.push(v);
      if (fields.length === 3) break;
    }
    // "China, Shanghai" reads as city-then-country everywhere else in the index.
    if (fields.length > 1 && countriesFromLocation(fields[0]).length) fields.push(fields.shift());
    // With the country known from the feed, only the last field is taken: business units come before it.
    location = (country ? fields.slice(-1) : fields).join(', ') || null;
  }
  const ms = Number(/id="postedOnFastDate" value="(\d{12,14})"/.exec(html)?.[1]);
  const d = ms ? new Date(ms) : null;
  return { location, posted_at: d && !isNaN(d.getTime()) ? d.toISOString() : null };
}

async function fetchLegacyJobs(board) {
  const feed = `${legacyCareerUrl(board)}&career_ns=job_listing_summary&resultType=XML`;
  const { ok, status, text } = await fetchText(feed, 60000);
  if (!ok) throw new Error(`SuccessFactors: portal HTTP ${status} for ${board.host}/${board.company}`);
  // A wrong company id or data centre answers the portal's HTML shell, not the feed.
  if (!/<Job-Listing>/.test(text)) throw new Error(`SuccessFactors HTTP 404 (not found): no job feed for ${board.host}/${board.company}`);
  const jobs = parseLegacyXml(text, board).slice(0, MAX_JOBS);
  for (let i = 0; i < jobs.length; i += DETAIL_BATCH_SIZE) {
    await Promise.all(jobs.slice(i, i + DETAIL_BATCH_SIZE).map(async (job) => {
      const { fields, exact_place: exact } = job.raw_data;
      delete job.raw_data.fields; delete job.raw_data.exact_place;
      if (exact && job.posted_at) return;   // the feed said it all
      try {
        const page = await fetchText(job.url, 20000);
        if (!page.ok) return;
        const country = placeFromFields(fields).location;
        const d = parseLegacyDetail(page.text, fields.flatMap((x) => x.values), country);
        if (d.location && !exact) job.location = country && !d.location.toLowerCase().includes(country.toLowerCase()) ? `${d.location}, ${country}` : d.location;
        if (!job.posted_at) job.posted_at = d.posted_at;
      } catch { /* the job keeps what the feed gave */ }
    }));
  }
  return { jobs, meta: { companyName: null } };
}

async function fetchJobs(clientname) {
  const legacy = legacyBoard(clientname);
  if (legacy) return fetchLegacyJobs(legacy);
  const host = String(clientname || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim().toLowerCase();
  if (!host || !host.includes('.')) {
    throw new Error(`SuccessFactors: invalid career host "${clientname}" (expected e.g. jobs.acme.com)`);
  }

  const { ok, status, contentType, text } = await fetchText(`https://${host}/sitemap.xml`, 20000);
  if (!ok) throw new Error(`SuccessFactors: sitemap HTTP ${status} for ${host}`);
  if (!/xml/i.test(contentType) && !/^\s*(<\?xml|<urlset|<rss|<sitemapindex)/i.test(text)) {
    throw new Error(`SuccessFactors: ${host} sitemap not XML (${contentType || 'unknown'})`);
  }

  // RSS (Google-Jobs) — everything inline, no per-job fetch.
  if (/<rss[\s>]|<item>/i.test(text)) {
    const jobs = parseRss(text).slice(0, MAX_JOBS);
    return { jobs, meta: { companyName: jobs.find(j => j.raw_data.company)?.raw_data.company || null } };
  }

  // urlset — enumerate job URLs, then fetch schema.org microdata per job.
  const urls = (await collectJobUrls(text)).slice(0, MAX_JOBS);
  if (!urls.length) throw new Error(`SuccessFactors: no job URLs found in sitemap for ${host}`);

  const jobs = [];
  for (let i = 0; i < urls.length; i += DETAIL_BATCH_SIZE) {
    const batch = urls.slice(i, i + DETAIL_BATCH_SIZE);
    const details = await Promise.all(batch.map(u => fetchDetail(u).then(d => ({ u, d }))));
    for (const { u, d } of details) {
      if (!d || !d.title) continue;
      jobs.push({
        external_id: `successfactors_${jobIdFromUrl(u)}`,
        title: d.title,
        department: null,
        location: d.location || locationFallback(d.description, u, d.title),
        workplace_type: null,
        employment_type: d.employment_type,
        salary_min: null, salary_max: null, salary_currency: null, salary_interval: null,
        description: d.description,
        url: u,
        posted_at: d.posted_at,
        raw_data: { source: 'sitemap', company: d.company },
      });
    }
  }

  if (urls.length >= MAX_JOBS) logger.warn({ host, cap: MAX_JOBS }, 'SuccessFactors: job list truncated at cap');
  return { jobs, meta: { companyName: jobs.find(j => j.raw_data.company)?.raw_data.company || null } };
}

module.exports = { fetchJobs, fetchDetail, locationFallback, parseDetailPage, parseRss, placeFromAddressLine, feedLocation, visibleDate,
  legacyBoard, legacyBoardFromUrl, legacyCareerUrl, parseLegacyXml, parseLegacyDetail };
