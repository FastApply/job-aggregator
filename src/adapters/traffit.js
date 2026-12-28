'use strict';
// Traffit adapter (Polish ATS). Every employer has its own subdomain: https://{slug}.traffit.com/career/;
// slug = the subdomain.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://{slug}.traffit.com/public/job_posts/published
//     request headers  X-Request-Page-Size: 100, X-Request-Current-Page: N   (10 a page without them)
//     response headers X-Result-Total-Count, X-Result-Total-Pages
//     -> [{id, url (".../public/an/{hash}?source=career_page"), valid_start ("2026-12-22 12:00:01", the
//         tenant's local time), awarded, advert: {name, language, values: [{field_id, value}], locations:
//         [{locality, region1, country, iso}], recruitment}, options: {...}}]
//   advert.values carries the text in the fields description / requirements / responsibilities /
//   benefits (HTML) plus the tenant's own short fields under hashed ids ("B2B", "Senior", "Zdalnie").
//   The list is the whole board, text included. An unknown subdomain answers 404.
const { stopIfAborted } = require('./stored-state');
const { client, mustBeOk, str, plain, htmlOrNull, workplaceOf } = require('./board-kit');

const request = client('Traffit', Number(process.env.TRAFFIT_GAP_MS || 500));
const PAGE = 100;
const MAX_PAGES = 30;
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'help', 'blog', 'docs', 'status', 'cdn', 'static', 'mail', 'demo', 'panel', 'support']);

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.traffit\.com(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`Traffit HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const baseOf = (slug) => `https://${slug}.traffit.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/career/`;

const TEXT_FIELDS = ['description', 'responsibilities', 'requirements', 'benefits'];

function toJob(j, slug) {
  const a = j.advert || {};
  const values = Array.isArray(a.values) ? a.values : [];
  const by = (id) => str((values.find((v) => v && v.field_id === id) || {}).value);
  const text = TEXT_FIELDS.map(by).filter((t) => plain(t)).join('\n');
  // The tenant's own short fields ("Zdalnie", "Hybrid") are the only place the workplace is stated.
  const short = values.filter((v) => v && !TEXT_FIELDS.includes(v.field_id) && v.field_id !== 'geolocation')
    .map((v) => plain(v.value)).filter((t) => t && t.length <= 40);
  const loc = (Array.isArray(a.locations) ? a.locations : []).map((l) => [l && l.locality, l && l.region1, l && l.country]
    .map((x) => str(x).trim()).filter(Boolean).filter((x, i, all) => all.indexOf(x) === i).join(', ')).filter(Boolean);
  const workplace = short.map(workplaceOf).find(Boolean) || null;
  return {
    external_id: `traffit_${slug}_${j.id}`,
    title: plain(a.name),
    department: null,
    location: [...new Set(loc)].join('; ') || (workplace === 'remote' ? 'Remote' : null),
    workplace_type: workplace,
    employment_type: null,
    description: htmlOrNull(text),
    url: str(j.url).replace(/[?#].*$/, ''),
    posted_at: /^\d{4}-\d{2}-\d{2}/.test(str(j.valid_start)) ? str(j.valid_start).slice(0, 10) : null,
    raw_data: { job_id: j.id, slug, language: a.language || null, recruitment_id: (a.recruitment && a.recruitment.id) || null, fields: short.slice(0, 12) },
  };
}

function parsePage(text) {
  let d;
  try { d = JSON.parse(text); } catch { return null; }
  return Array.isArray(d) ? d.filter((j) => j && j.id != null && j.advert && j.url) : null;
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const rows = [];
  let pages = 1;
  for (let page = 1; page <= pages && page <= MAX_PAGES; page++) {
    stopIfAborted(opts, 'Traffit');
    const r = await request(`${baseOf(slug)}/public/job_posts/published`, {
      accept: 'application/json', headers: { 'x-request-page-size': String(PAGE), 'x-request-current-page': String(page) },
    });
    if (page === 1) mustBeOk('Traffit', r, `career page "${slug}"`);
    else if (r.status !== 200) throw new Error(`Traffit HTTP ${r.status} on page ${page} (retry)`);
    const list = parsePage(r.text);
    if (!list) throw new Error('Traffit unexpected page (retry)');
    rows.push(...list);
    pages = Number(r.headers && r.headers.get('x-result-total-pages')) || 1;
    if (!list.length) break;
  }
  const seen = new Set();
  const jobs = rows.filter((j) => !seen.has(String(j.id)) && seen.add(String(j.id))).map((j) => toJob(j, slug));
  return { jobs, meta: { capped: pages > MAX_PAGES } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, parsePage };
