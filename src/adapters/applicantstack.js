'use strict';
// ApplicantStack adapter (Swipeclock; small and mid-size US employers). Every employer has its own
// subdomain: https://{slug}.applicantstack.com/x/openings; slug = the subdomain.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://{slug}.applicantstack.com/x/openings -> <table id="data-table"> with one row per opening.
//     The first column is the title, linked to .../x/detail/{code}; the other columns are the
//     employer's own choice ("Country", "City/Region", "Location", "Department", "Job Type", ...), so
//     they are read by their header. A page holds 100 openings and states the count ("Showing 1 - 100
//     of 234"); the next ones are at ?pge=2 ... ?pge=9 (the name the page's own pager uses; ?page=2
//     redirects to the sign-in page). ?pge=10 and beyond answer "Invalid page number", so a board
//     past 900 openings is read a second time from the other end (?sort=0&sortdir=d, by title
//     descending), which reaches 1,800; a board longer than that is reported as capped. The logo is
//     <img id="logo"> with the employer's name as alt.
//   GET .../x/detail/{code} -> a JobPosting JSON-LD (title, description, datePosted, jobLocation,
//     hiringOrganization.name).
// An unknown subdomain redirects to www.applicantstack.com.
// A board costs one request per 100 openings plus one per posting not yet described.
const { client, mustBeOk, str, plain, attr, ldJobPosting, ldFields, withDetails } = require('./board-kit');
const { stopIfAborted } = require('./stored-state');

const request = client('ApplicantStack', Number(process.env.APPLICANTSTACK_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const MAX_PAGES = 9;
const VENDOR_HOSTS = new Set(['www', 'app', 'public', 'help', 'support', 'api', 'blog', 'status', 'login', 'secure', 'cdn', 'static', 'mail']);

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.applicantstack\.com(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`ApplicantStack HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const baseOf = (slug) => `https://${slug}.applicantstack.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/x/openings`;

/** The openings page: {company: {name, logo}, rows: [{code, title, cols: {header: value}}], total}, or null. */
function parseBoard(html, slug) {
  const h = str(html);
  const t = h.match(/<table[^>]*id="data-table"[\s\S]*?<\/table>/);
  if (!t && !/applicantstack/i.test(h)) return null;
  const logoTag = (h.match(/<img[^>]*id="logo"[^>]*>/) || [''])[0];
  const logo = attr(logoTag, 'src');
  const company = { name: attr(logoTag, 'alt') || plain((h.match(/<title>([\s\S]*?)<\/title>/) || [])[1]).replace(/^Job Openings\s*-\s*/i, '') || null,
    logo: logo ? new URL(logo, `${baseOf(slug || 'x')}/`).href : null };
  const rows = [];
  const seen = new Set();
  if (t) {
    const heads = [...t[0].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => plain(m[1]).toLowerCase());
    for (const tr of t[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
      const code = (tr[1].match(/\/x\/detail\/([a-z0-9]+)/i) || [])[1];
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => plain(m[1]));
      const cols = {};
      cells.forEach((c, i) => { if (heads[i] && c && !/^n\/a$/i.test(c)) cols[heads[i]] = c; });
      rows.push({ code, title: cells[0] || '', cols });
    }
  }
  const total = Number(((h.match(/Showing\s+\d+\s*-\s*\d+\s+of\s+([\d,]+)/i) || [])[1] || '').replace(/,/g, '')) || rows.length;
  return { company, rows, total };
}

const pick = (cols, re) => { const k = Object.keys(cols).find((x) => re.test(x)); return k ? cols[k] : null; };

function toJob(row, slug, ld = null) {
  const f = ldFields(ld);
  const place = [pick(row.cols, /city|region|town/), pick(row.cols, /^state|province/), pick(row.cols, /country/)].filter(Boolean).join(', ')
    || pick(row.cols, /location|office|site|centre|center/);
  return {
    external_id: `applicantstack_${row.code}`,
    title: row.title || f.title || '',
    department: pick(row.cols, /department|team|division|category/),
    location: place || f.location || null,
    workplace_type: f.workplace_type || null,
    employment_type: pick(row.cols, /job type|employment|type|status/) || f.employment_type || null,
    salary_min: f.salary_min || null, salary_max: f.salary_max || null, salary_currency: f.salary_currency || null, salary_interval: f.salary_interval || null,
    description: f.description || null,
    url: `${baseOf(slug)}/x/detail/${row.code}`,
    posted_at: f.posted_at || null,
    raw_data: { job_id: row.code, slug, columns: row.cols },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await request(`${baseOf(slug)}/x/openings`);
  if (r.status === 200 && !new RegExp(`^https://${slug}\\.applicantstack\\.com/`).test(r.url)) throw new Error(`ApplicantStack HTTP 404 (not found): no openings page "${slug}"`);
  mustBeOk('ApplicantStack', r, `openings page "${slug}"`);
  const board = parseBoard(r.text, slug);
  if (!board) throw new Error('ApplicantStack unexpected page (retry)');
  const seen = new Set(board.rows.map((x) => x.code));
  // Title ascending (the page's own order) first, then descending for what lies past the ninth page.
  for (const order of ['', 'sort=0&sortdir=d&']) {
    for (let page = order ? 1 : 2; page <= MAX_PAGES && board.rows.length < board.total; page++) {
      stopIfAborted(opts, 'ApplicantStack');
      const next = await request(`${baseOf(slug)}/x/openings?${order}pge=${page}`);
      if (next.status !== 200) throw new Error(`ApplicantStack HTTP ${next.status} on page ${page} (retry)`);
      const fresh = ((parseBoard(next.text, slug) || {}).rows || []).filter((x) => !seen.has(x.code));
      if (!fresh.length) break;
      for (const x of fresh) { seen.add(x.code); board.rows.push(x); }
    }
  }
  const jobs = await withDetails('ApplicantStack', board.rows, opts, {
    keyOf: (row) => `applicantstack_${row.code}`,
    detail: async (row) => {
      const d = await request(`${baseOf(slug)}/x/detail/${row.code}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      return d.status === 200 ? ldJobPosting(d.text) : null;
    },
    toJob: (row, ld) => toJob(row, slug, ld),
  });
  return { jobs, meta: { companyName: board.company.name, logoUrl: board.company.logo, capped: board.total > board.rows.length } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/([a-z0-9-]+)\.applicantstack\.com\/x\/(?:detail|apply)\/([a-z0-9]+)/i);
  if (!m) return 'SKIP';
  const r = await request(`${baseOf(m[1].toLowerCase())}/x/detail/${m[2]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`ApplicantStack HTTP ${r.status} (retry)`);
  return ldFields(ldJobPosting(r.text)).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
