// Trakstar Hire adapter (formerly Recruiterbox) — every employer board is its own subdomain:
// https://{slug}.hire.trakstar.com/. slug = the subdomain (the account's "client name"), lowercased;
// Trakstar writes it in the account's own case ("RideCo") but matches it in any case.
// Postings live at /jobs/{id}/ (ids like "fk0zlkq"). {slug}.recruiterbox.com 301s to the same board.
//
// Recruiterbox's open JSON API still answers, no key. Read 2026-12-08:
//   GET https://jsapi.hire.trakstar.com/v1/openings?client_name={slug}&limit=100&offset=N
//       (jsapi.recruiterbox.com gives the same answer)
//     -> {meta: {offset, limit, total}, objects: [{id, title, client_name, description (HTML, whole),
//         location: {city, state, country, zipcode}, tags[], hosted_url, allows_remote (bool),
//         position_type ("full_time", "part_time", "contract" ...), team (the department, or null),
//         close_date}]}. limit defaults to 20 and takes 100; HappyFactory's 160 postings came in two
//         pages, the same 7 ids as RideCo's board page.
//     An unknown client is HTTP 400 {"client_name": "Invalid client name"}; a board with nothing
//     open is total: 0.
//   GET https://{slug}.hire.trakstar.com/jobs/{id}/ -> HTML with a JobPosting JSON-LD carrying
//       datePosted and the employer's logo, which the API lacks. The JSON-LD is not valid JSON (raw
//       line breaks inside the description string), so the two fields are read by pattern.
// So a board costs one request per 100 jobs for everything but the posting date, plus one per job
// for the date (capped at MAX_DETAILS; TRAKSTAR_MAX_DETAILS=0 turns it off). The API has no pay.
const { describedSet, stopIfAborted } = require('./stored-state');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const API = 'https://jsapi.hire.trakstar.com/v1/openings';
const PAGE_SIZE = 100;
const MAX_PAGES = 30; // 3,000 jobs
// Posting pages read per board for posted_at; past that a job is whole but for its date.
const MAX_DETAILS = Number(process.env.TRAKSTAR_MAX_DETAILS || 200);
const MIN_GAP_MS = Number(process.env.TRAKSTAR_GAP_MS || 600);
const fetchTimeoutMs = 15 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the whole process: the API and every board are the same Trakstar app.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

// Trakstar's own hosts, never an employer board ("careers" and "trakstar" are real boards).
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'jsapi', 'help', 'support', 'status']);

function slugOf(slug) {
  let s = String(slug || '').trim().toLowerCase().replace(/^[^@/]*@/, ''); // "name@host" rows
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9_-]+)\.(?:hire\.trakstar\.com|recruiterbox\.com)(?:[/?#]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Trakstar HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}

const baseOf = (slug) => `https://${slug}.hire.trakstar.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/`;

// GET, without following redirects. Returns {status, body}.
async function get(url, accept) {
  for (let attempt = 1; ; attempt++) {
    await turn();
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Trakstar network error (retry): ${e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(5000 * attempt); continue; }
    const body = res.status === 200 || res.status === 400 ? await res.text() : '';
    return { status: res.status, body };
  }
}

// One page of the openings API: {total, objects}.
async function getOpenings(slug, offset) {
  const r = await get(`${API}?client_name=${encodeURIComponent(slug)}&limit=${PAGE_SIZE}&offset=${offset}`, 'application/json');
  if (r.status === 404 || (r.status === 400 && /Invalid client name/i.test(r.body))) throw new Error('Trakstar HTTP 404 (not found): invalid client name');
  if (r.status !== 200) throw new Error(`Trakstar HTTP ${r.status} (retry)`);
  let d;
  try { d = JSON.parse(r.body); } catch { throw new Error('Trakstar unexpected answer (retry)'); }
  if (!d || !Array.isArray(d.objects) || !d.meta || !Number.isFinite(Number(d.meta.total))) throw new Error('Trakstar unexpected answer (retry)');
  return { total: Number(d.meta.total), objects: d.objects };
}

const EMPLOYMENT = { full_time: 'Full-time', part_time: 'Part-time', contract: 'Contract', contractor: 'Contract', temporary: 'Temporary', internship: 'Internship', intern: 'Internship', volunteer: 'Volunteer' };

function openingLocation(loc) {
  if (!loc || typeof loc !== 'object') return null;
  const parts = [];
  for (const x of [loc.city, loc.state, loc.country]) {
    const v = typeof x === 'string' ? x.trim() : '';
    if (v && !parts.some((q) => q.toLowerCase() === v.toLowerCase())) parts.push(v);
  }
  return parts.length ? parts.join(', ') : null;
}

/**
 * What a posting page adds to the API: {posted_at, logoUrl, companyName}. Its JSON-LD is broken JSON (line
 * breaks inside the description string), so the two values are matched, not parsed.
 */
function parseJobPage(html) {
  const ld = (String(html || '').match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/) || [])[1] || '';
  const posted = (ld.match(/"datePosted"\s*:\s*"(\d{4}-\d{2}-\d{2}(?:T[^"]*)?)"/) || [])[1];
  const logo = (ld.match(/"logo"\s*:\s*"(https?:\/\/[^"\s]+)"/) || [])[1];
  // The employer's own name: the API's client_name is the account name, often the slug ("planate"
  // for Planate Management Group).
  const org = (ld.match(/"hiringOrganization"\s*:\s*\{[^}]*?"name"\s*:\s*"([^"]+)"/) || [])[1];
  return { posted_at: posted || null, logoUrl: logo || null, companyName: org ? org.trim() : null };
}

/**
 * An opening of the API (and what its posting page added, when that was read) as a job.
 * @param {object} o the API object
 * @param {{posted_at: string|null}|null} page parseJobPage() of the posting page
 */
function toJob(o, slug, page = null) {
  const type = String(o.position_type || '').toLowerCase();
  return {
    external_id: `trakstar_${o.id}`,
    title: String(o.title || '').trim(),
    department: (typeof o.team === 'string' && o.team.trim()) || null,
    location: openingLocation(o.location),
    // "Allows remote" is the only workplace signal Trakstar gives; it has no hybrid or on-site flag.
    workplace_type: o.allows_remote === true ? 'remote' : null,
    employment_type: type ? EMPLOYMENT[type] || type.replace(/_/g, ' ') : null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: (typeof o.description === 'string' && o.description.trim()) || null,
    // hosted_url carries the account's own case ("RideCo.hire..."); the lowercase host is the same page.
    url: `${baseOf(slug)}/jobs/${o.id}/`,
    posted_at: (page && page.posted_at) || null,
    raw_data: { id: o.id, slug, tags: Array.isArray(o.tags) && o.tags.length ? o.tags : null, close_date: o.close_date || null },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const openings = [];
  const seen = new Set();
  let capped = false;
  let total = 0;
  for (let page = 0; ; page++) {
    const got = await getOpenings(slug, page * PAGE_SIZE);
    total = got.total;
    for (const o of got.objects) {
      if (!o || !o.id || seen.has(o.id)) continue;
      seen.add(o.id);
      openings.push(o);
    }
    if (!got.objects.length || (page + 1) * PAGE_SIZE >= total) break;
    if (page + 1 >= MAX_PAGES) { capped = true; break; }
  }
  if (openings.length < total) capped = true;
  // A posting already stored with text needs no page: it is read for the date alone, and the stored date is kept.
  const described = describedSet(opts);
  const jobs = [];
  let read = 0;
  let logoUrl = null;
  let orgName = null;
  for (let i = 0; i < openings.length; i++) {
    stopIfAborted(opts, 'Trakstar');
    let page = null;
    if (!described.has(`trakstar_${openings[i].id}`) && read++ < MAX_DETAILS) {
      const r = await get(`${baseOf(slug)}/jobs/${openings[i].id}/`, 'text/html').catch(() => null);
      if (r && r.status === 200) {
        page = parseJobPage(r.body);
        if (!logoUrl) logoUrl = page.logoUrl;
        if (!orgName) orgName = page.companyName;
      }
    }
    jobs.push(toJob(openings[i], slug, page));
  }
  // The row has no logo and every posting was already stored, so no page was opened: one posting
  // page gives the logo (and the employer's name).
  if (opts.needsLogo && !logoUrl && openings.length) {
    stopIfAborted(opts, 'Trakstar');
    const r = await get(`${baseOf(slug)}/jobs/${openings[0].id}/`, 'text/html').catch(() => null);
    if (r && r.status === 200) {
      const p = parseJobPage(r.body);
      logoUrl = p.logoUrl;
      if (!orgName) orgName = p.companyName;
    }
  }
  const name = openings.length && typeof openings[0].client_name === 'string' ? openings[0].client_name.trim() : '';
  return { jobs, meta: { companyName: orgName || name || null, logoUrl, capped } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, parseJobPage, openingLocation, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
