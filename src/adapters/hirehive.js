// HireHive adapter — every employer board is its own subdomain: https://{slug}.hirehive.com/.
// slug = the subdomain. Postings live at /{title-and-place}-{code} (older links: /job/{numericId}/{title}).
//
// HireHive has an open JSON API on the board's own host, no key. Read 2026-12-08:
//   GET https://{slug}.hirehive.com/api/v2/jobs?page=N&page_size=100
//     -> { meta: {page, page_size, total_items, total_pages, has_next_page}, links, items: [{
//          id ("job_jlCdka": the code that ends hosted_url), title, location (the town as typed),
//          state_code, country {name, code}, salary (free text, mostly null or ""),
//          description {html, text} (the whole posting), category {id, name} | null,
//          type {type: "FullTime", name: "Full Time"}, experience {type, name}, language,
//          published_date, created_date (ISO), hosted_url,
//          compensation_tiers [{type: none|fixed_salary|range_salary, interval: none|hour|year...,
//                               currency_code, min_value, max_value, information}] }] }
//     page_size is 1..100 (400 past that; default 30). A page past the last is 200 with no items.
//   /api/v1/jobs gives the same postings unpaged with a numeric id and epoch dates but no pay tiers;
//     v2 is used because it pages and carries pay.
// Unknown subdomain -> 404 {"message":"Company not found"}. A board with nothing open -> 200,
// total_items 0. So a board costs one request per 100 jobs and nothing per job.
// The API names neither the company nor its logo. The board's home page does: its header holds
// <img class="hh-company-logo" src="..." alt="{Company} Logo">, or <h2 class="hh-company-logo">{Company}</h2>
// on a board without one, and <title>Careers | Jobs at {Company}</title>. The logo link is signed
// (storage.hirehive.com ...&se={3 months on}&sig=...; 404 without the signature), so the page is read
// only when the crawler asks (opts.needsLogo: no logo yet, or the stored one about to expire).
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const PAGE_SIZE = 100;
const MAX_PAGES = 30; // 3,000 jobs
const MIN_GAP_MS = Number(process.env.HIREHIVE_GAP_MS || 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: every board is the same HireHive app, so boards take turns.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// HireHive's own hosts, never an employer board.
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'accounts', 'account', 'help', 'blog', 'support', 'my', 'docs', 'status', 'cdn']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.hirehive\.com(?:[:/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`HireHive HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.hirehive.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;

const decodeAttr = (v) => String(v).replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The board home page's logo link and company name: {logoUrl, companyName}. */
function parseHome(html) {
  const h = String(html || '');
  const img = (h.match(/<img\b[^>]*\bclass="[^"]*\bhh-company-logo\b[^"]*"[^>]*>/i) || [])[0] || '';
  const src = (img.match(/\bsrc="([^"]+)"/i) || [])[1];
  // The link carries rscd=inline;filename="x.png": its quotes are percent-encoded so it is a plain URL.
  const logoUrl = src && /^https:\/\//i.test(src) ? decodeAttr(src).replace(/"/g, "%22").replace(/ /g, "%20") : null;
  const title = (h.match(/<title>\s*Careers\s*\|\s*Jobs at\s+([^<]+?)\s*<\/title>/i) || [])[1];
  const alt = (img.match(/\balt="([^"]+?)\s+Logo"/i) || [])[1];
  const heading = (h.match(/<h2\b[^>]*\bclass="[^"]*\bhh-company-logo\b[^"]*"[^>]*>\s*([^<]+?)\s*<\/h2>/i) || [])[1];
  const name = title || alt || heading;
  return { logoUrl, companyName: name ? decodeAttr(name).trim() : null };
}

/** The board home page, for its header (logo and name); null when it cannot be read. */
async function getHome(slug) {
  await turn();
  try {
    const res = await fetch(`${baseOf(slug)}/`, { headers: { 'user-agent': UA, accept: 'text/html' }, signal: AbortSignal.timeout(30000) });
    return res.status === 200 ? await res.text() : null;
  } catch { return null; }
}

/** One page of the board's postings, as the API answers it. */
async function getJobsPage(slug, page) {
  const url = `${baseOf(slug)}/api/v2/jobs?page=${page}&page_size=${PAGE_SIZE}`;
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`HireHive network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    if (res.status === 404) throw new Error('HireHive HTTP 404 (not found)');
    if (res.status !== 200) throw new Error(`HireHive HTTP ${res.status} (retry)`);
    let body;
    try { body = await res.json(); } catch { throw new Error('HireHive unexpected answer (retry)'); }
    if (!body || !Array.isArray(body.items) || !body.meta) throw new Error('HireHive unexpected answer (retry)');
    return body;
  }
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const amount = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const INTERVALS = new Set(['hour', 'day', 'week', 'month', 'year']);

/** "job_jlCdka" -> "jlCdka": the code the public posting URL ends with. */
const codeOf = (id) => String(id == null ? '' : id).replace(/^job_/, '');

/** Pay from the first compensation tier that names an amount: {min, max, currency, interval}. */
function payOf(tiers) {
  for (const t of Array.isArray(tiers) ? tiers : []) {
    if (!t) continue;
    const lo = amount(t.min_value);
    const hi = amount(t.max_value);
    if (!lo && !hi) continue;
    const interval = String(t.interval || '').toLowerCase();
    return { min: lo || hi, max: hi || lo, currency: str(t.currency_code), interval: INTERVALS.has(interval) ? interval : null };
  }
  return { min: null, max: null, currency: null, interval: null };
}

function locationOf(p) {
  const country = p.country && (str(p.country.name) || str(p.country.code));
  const parts = [str(p.location), str(p.state_code), country].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/** One /api/v2/jobs item as a job. */
function toJob(p, slug) {
  const code = codeOf(p.id);
  const pay = payOf(p.compensation_tiers);
  const place = `${p.location || ''} ${p.title || ''}`;
  const tier = (Array.isArray(p.compensation_tiers) ? p.compensation_tiers : []).find((t) => t && str(t.information));
  return {
    external_id: `hirehive_${code}`,
    title: String(p.title || '').trim(),
    department: (p.category && str(p.category.name)) || null,
    location: locationOf(p),
    workplace_type: /\bhybrid\b/i.test(place) ? 'hybrid' : /\bremote\b/i.test(place) ? 'remote' : null,
    employment_type: (p.type && str(p.type.name)) || null,
    salary_min: pay.min,
    salary_max: pay.max,
    salary_currency: pay.currency,
    salary_interval: pay.interval,
    description: (p.description && str(p.description.html)) || null,
    url: str(p.hosted_url) || `${baseOf(slug)}/job/${code}`,
    posted_at: str(p.published_date) || str(p.created_date),
    raw_data: {
      id: p.id, slug,
      experience: (p.experience && p.experience.name && p.experience.name !== 'NA' ? p.experience.name : null),
      language: (p.language && p.language.code) || null,
      salary_text: str(p.salary),
      pay_note: tier ? tier.information.trim() : null,
    },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const jobs = [];
  const seen = new Set();
  let capped = false;
  for (let page = 1; ; page++) {
    const body = await getJobsPage(slug, page);
    for (const p of body.items) {
      const code = p && codeOf(p.id);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      jobs.push(toJob(p, slug));
    }
    if (!body.items.length || !body.meta.has_next_page) break;
    if (page >= MAX_PAGES) { capped = true; break; }
  }
  const meta = { capped };
  if (opts.needsLogo) {
    const home = await getHome(slug);
    if (home) Object.assign(meta, parseHome(home));
  }
  return { jobs, meta };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, payOf, locationOf, codeOf, parseHome, boardLogo: true };
