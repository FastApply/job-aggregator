'use strict';
// Workstream adapter (hourly hiring: restaurants, retail, franchises). Every employer ("brand") is a
// path on one host: https://www.workstream.us/j/{hash}/{brand}; slug = "{hash}/{brand}".
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://www.workstream.us/j/{hash}/{brand}/positions -> every open position as a card:
//     <div class="position-card" ...> <a href=".../j/{hash}/{brand}/{location}/{title-slug}-{id}?locale=en">
//     {title}</a> ... <div class="position-address">{street, city, region, country}</div> ...
//     <span class="mute fz13px">$22.00 - 28.00 per hour</span>
//     The brand's name is the header logo's alt; the logo is its src.
//   GET .../j/{hash}/{brand}/{location}/{title-slug}-{id} -> a JobPosting JSON-LD (title, description,
//     datePosted, employmentType, jobLocation, baseSalary).
// An unknown brand answers 404.
// A board costs one request plus one per posting not yet described.
const { client, mustBeOk, str, plain, attr, ldJobPosting, ldFields, withDetails } = require('./board-kit');
const { normalizeSalaryInterval } = require('../utils/salary');

const request = client('Workstream', Number(process.env.WORKSTREAM_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const HOST = 'https://www.workstream.us';

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?workstream\.us\/j\/([0-9a-f]{6,12})\/([^/?#]+)/i);
  if (m) s = `${m[1]}/${m[2]}`;
  s = s.toLowerCase();
  if (!/^[0-9a-f]{6,12}\/[a-z0-9][a-z0-9_-]{0,100}$/.test(s)) throw new Error(`Workstream HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/j/${slugOf(slug)}`;

/** "$22.00 - 28.00 per hour" -> {min, max, currency, interval}; nulls when it is not pay. A bare "$" is CAD at a Canadian address. */
function parsePay(s, address = '') {
  const t = str(s);
  const nums = [...t.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ''))).filter((n) => n > 0);
  if (!nums.length || !/[$£€]|per\s/i.test(t)) return { min: null, max: null, currency: null, interval: null };
  return { min: Math.min(...nums), max: Math.max(...nums), currency: /£/.test(t) ? 'GBP' : /€/.test(t) ? 'EUR' : /\bCA\$|CAD/.test(t) || /,\s*Canada\s*$/i.test(str(address)) ? 'CAD' : 'USD', interval: normalizeSalaryInterval((t.match(/per\s+(\w+)/i) || [])[1]) || null };
}

/** The positions page: {company: {name, logo}, rows: [{id, path, title, address, pay}]}, or null. */
function parseBoard(html) {
  const h = str(html);
  if (!/position-card|corporate-header|workstream/i.test(h)) return null;
  const logoTag = (h.match(/<img[^>]*class="h42px"[^>]*>/) || [''])[0];
  const rows = [];
  const seen = new Set();
  const parts = h.split(/<div class="position-card\b/).slice(1);
  for (const part of parts) {
    const a = part.match(/<a\b[^>]*href="https?:\/\/[^/"]+(\/j\/[0-9a-f]+\/[^/"?]+\/[^/"?]+\/[^/"?]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const id = (a[1].match(/-([0-9a-f]{6,12})$/) || [])[1] || a[1].split('/').pop();
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id, path: a[1], title: plain(a[2]),
      address: plain((part.match(/<div class="position-address[^"]*">([\s\S]*?)<\/div>/) || [])[1]) || null,
      pay: plain((part.match(/icon-rate-of-pay[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/) || [])[1]) || null,
    });
  }
  return { company: { name: attr(logoTag, 'alt') || null, logo: attr(logoTag, 'src') || null }, rows };
}

function toJob(row, slug, ld = null) {
  const f = ldFields(ld);
  const pay = f.salary_min ? { min: f.salary_min, max: f.salary_max, currency: f.salary_currency, interval: f.salary_interval } : parsePay(row.pay, row.address);
  // The page states USD for every brand; a Canadian address pays in Canadian dollars.
  if (pay.currency === 'USD' && /,\s*Canada\s*$/i.test(str(row.address))) pay.currency = 'CAD';
  // "1982 Columbia Ave, Castlegar, BC V1N 2W7, Canada": the street is dropped, the town kept.
  const addr = str(row.address).split(',').map((x) => x.trim()).filter(Boolean);
  return {
    external_id: `workstream_${row.id}`,
    title: row.title || f.title || '',
    department: null,
    location: f.location || (addr.length > 2 ? addr.slice(-3).join(', ').replace(/\s+[A-Z]\d[A-Z]\s?\d[A-Z]\d|\s+\d{5}(-\d{4})?/, '') : row.address) || null,
    workplace_type: f.workplace_type || null,
    employment_type: f.employment_type || null,
    salary_min: pay.min, salary_max: pay.max, salary_currency: pay.min ? pay.currency : null, salary_interval: pay.min ? pay.interval : null,
    description: f.description || null,
    url: `${HOST}${row.path}`,
    posted_at: f.posted_at || null,
    raw_data: { job_id: row.id, slug, address: row.address, pay: row.pay },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await request(`${HOST}/j/${slug}/positions`);
  mustBeOk('Workstream', r, `brand page "${slug}"`);
  const board = parseBoard(r.text);
  if (!board) throw new Error('Workstream unexpected page (retry)');
  const jobs = await withDetails('Workstream', board.rows, opts, {
    keyOf: (row) => `workstream_${row.id}`,
    detail: async (row) => {
      const d = await request(`${HOST}${row.path}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      return d.status === 200 ? ldJobPosting(d.text) : null;
    },
    toJob: (row, ld) => toJob(row, slug, ld),
  });
  return { jobs, meta: { companyName: board.company.name, logoUrl: board.company.logo, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const m = str(url).match(/^https?:\/\/(?:www\.)?workstream\.us(\/j\/[0-9a-f]+\/[^/?#]+\/[^/?#]+\/[^/?#]+)/i);
  if (!m) return 'SKIP';
  const r = await request(`${HOST}${m[1]}`);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Workstream HTTP ${r.status} (retry)`);
  return ldFields(ldJobPosting(r.text)).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseBoard, parsePay, fetchTimeoutMs, wantsStoredState: true, boardLogo: true };
