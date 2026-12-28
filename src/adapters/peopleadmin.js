'use strict';
// PeopleAdmin adapter (PowerSchool; US universities and colleges). Every institution has its own
// subdomain: https://{slug}.peopleadmin.com/; slug = the subdomain. Institutions that put the site on
// their own domain (jobs.{school}.edu) are not covered: the host does not name the platform.
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://{slug}.peopleadmin.com/postings/all_jobs.atom -> an Atom feed of every open posting:
//     <title>{institution}: All Jobs</title>, then per <entry>: <id> and <link href> (.../postings/{id}),
//     <published>, <title>, and <content> with the posting's text as escaped HTML.
//   GET .../postings/{id} -> the posting's facts as <tr><th>{label}</th><td>{value}</td></tr> rows. The
//     labels are each institution's own ("Position Location", "Campus Location", "Department",
//     "Full Time/Part Time", ...), so they are matched loosely.
// An unknown subdomain answers 404.
// A board costs one request plus one per posting not yet described (for its place and department).
const { client, mustBeOk, str, plain, htmlOrNull, isoOrNull, decodeEntities, withDetails } = require('./board-kit');

const request = client('PeopleAdmin', Number(process.env.PEOPLEADMIN_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'help', 'support', 'login', 'sso', 'status', 'cdn', 'static', 'mail', 'info', 'go']);

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.peopleadmin\.com(?:[/?#:]|$)/);
  if (m) s = m[1];
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s) || VENDOR_HOSTS.has(s)) throw new Error(`PeopleAdmin HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const baseOf = (slug) => `https://${slug}.peopleadmin.com`;
const careerUrl = (slug) => `${baseOf(slugOf(slug))}/postings/search`;

const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ''; };
const unCdata = (s) => str(s).replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');

/** The Atom feed: {company, rows: [{id, title, postedAt, html}]}, or null when it is not one. */
function parseFeed(xml) {
  const x = str(xml);
  if (!/<feed\b/.test(x)) return null;
  const company = plain(decodeEntities(unCdata(tag(x.split('<entry')[0], 'title')))).replace(/\s*:\s*All Jobs\s*$/i, '') || null;
  const rows = [];
  const seen = new Set();
  for (const m of x.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const id = (e.match(/\/postings\/(\d+)/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, title: plain(decodeEntities(unCdata(tag(e, 'title')))), postedAt: isoOrNull(tag(e, 'published').trim()), html: decodeEntities(unCdata(tag(e, 'content'))).trim() });
  }
  return { company, rows };
}

/** The posting page's label/value rows as {label: value} (labels lower-cased), or null when there are none. */
function parseFacts(html) {
  const facts = {};
  for (const m of str(html).matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>\s*<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
    const k = plain(m[1]).toLowerCase();
    const v = plain(m[2]);
    if (k && v && !(k in facts)) facts[k] = v;
  }
  return Object.keys(facts).length ? facts : null;
}
const fact = (facts, re, not) => { const k = Object.keys(facts || {}).find((x) => re.test(x) && !(not && not.test(x))); return k ? facts[k] : null; };

function toJob(row, slug, facts = null) {
  const type = fact(facts, /full.?time.*part.?time|^time type|employment (type|status)|appointment type|^position type/);
  return {
    external_id: `peopleadmin_${slug}_${row.id}`,
    title: row.title,
    department: fact(facts, /^(department|division|college|school|unit)\b/, /number|code|contact|head/),
    location: fact(facts, /location|campus/, /code|map|parking/),
    workplace_type: null,
    employment_type: type && type.length <= 60 ? type : null,
    description: htmlOrNull(row.html),
    url: `${baseOf(slug)}/postings/${row.id}`,
    posted_at: row.postedAt,
    raw_data: { job_id: Number(row.id), slug, vacancy: fact(facts, /vacancy id|posting number|requisition|job number/), salary: fact(facts, /salary|hiring range|pay rate|pay range/) },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const r = await request(`${baseOf(slug)}/postings/all_jobs.atom`, { accept: 'application/atom+xml,application/xml;q=0.9,*/*;q=0.8' });
  mustBeOk('PeopleAdmin', r, `postings feed "${slug}"`);
  const feed = parseFeed(r.text);
  if (!feed) throw new Error('PeopleAdmin unexpected page (retry)');
  const jobs = await withDetails('PeopleAdmin', feed.rows, opts, {
    keyOf: (row) => `peopleadmin_${slug}_${row.id}`,
    detail: async (row) => {
      const d = await request(`${baseOf(slug)}/postings/${row.id}`);
      if (d.status === 404 || d.status === 410) return 'GONE';
      return d.status === 200 ? parseFacts(d.text) : null;
    },
    toJob: (row, facts) => toJob(row, slug, facts),
  });
  return { jobs, meta: { companyName: feed.company, capped: false } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, parseFeed, parseFacts, fetchTimeoutMs, wantsStoredState: true };
