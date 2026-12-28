'use strict';
// tal.net adapter (Oleeo, formerly WCN; banks, consultancies, UK public bodies). Every employer has its
// own subdomain and one or more numbered job boards on it. A tenant's boards differ in purpose ("Current
// Openings - Europe", "Campus Events"), so each board is its own slug: "{tenant}/{board}", or
// "{tenant}/{appcentre}/{board}" for a board that lives under one of the tenant's other portals
// ("lek/appcentre-2/3" is L.E.K.'s Americas board; its Europe board is "lek/1").
//
// Read 2026-12-28 with plain GETs (no cookies, no login):
//   GET https://{tenant}.tal.net[/vx/{appcentre}]/candidate -> the portal's home page, which links its
//     boards (".../{appcentre}/brand-N/candidate/jobboard/vacancy/{board}/adv/").
//   GET https://{tenant}.tal.net[/vx/{appcentre}]/candidate/jobboard/vacancy/{board}/feed -> an Atom feed
//     of the board: <title> (the board's name), <author><name>{employer}</name>, then per <entry>:
//     <link href> (".../candidate/so/pm/1/pl/{n}/opp/{id}-{title-slug}/en-GB"), <title>, <published>,
//     and a short <content> ("Title:..<br/> Location:London<br/> Closing Date:..").
//   GET the entry's link -> the posting as a read-only form: each field is a label
//     (<span class="hform_lbl_text">Job Description</span>) followed by its value in
//     <div class="form-control-static">. The fields are the employer's own; the long ones are the text.
// A board asked for under the wrong portal, or one the tenant does not have, redirects to the candidate
// home page; an unknown tenant does not resolve. The /pl/{n}/ in a posting link is NOT the board number
// (L.E.K.'s board 3 links /pl/6/), so a posting link does not name its board: boardsOf() finds it.
// A board costs one request plus one per posting not yet described.
const { client, mustBeOk, str, plain, htmlOrNull, isoOrNull, decodeEntities, element, inner, withDetails } = require('./board-kit');

const request = client('tal.net', Number(process.env.TALNET_GAP_MS || 500));
const fetchTimeoutMs = 30 * 60 * 1000;
const VENDOR_HOSTS = new Set(['www', 'app', 'api', 'help', 'support', 'status', 'cdn', 'static', 'mail', 'login']);

function slugOf(slug) {
  let s = str(slug).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.tal\.net(\/[^?#]*)?/);
  if (m) {
    const path = m[2] || '';
    const board = (path.match(/\/jobboard\/vacancy\/(\d+)/) || [])[1];
    const portal = (path.match(/\/(appcentre-[a-z0-9]+)\//) || [])[1];
    s = board ? [m[1], portal, board].filter(Boolean).join('/') : '';
  }
  const p = s.match(/^([a-z0-9][a-z0-9-]{0,62})\/(?:(appcentre-[a-z0-9]{1,30})\/)?(\d{1,4})$/);
  if (!p || VENDOR_HOSTS.has(p[1])) throw new Error(`tal.net HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const parts = (slug) => {
  const bits = slug.split('/');
  const tenant = bits[0];
  const board = bits[bits.length - 1];
  const portal = bits.length === 3 ? bits[1] : null;
  return { tenant, board, portal, base: `https://${tenant}.tal.net${portal ? `/vx/${portal}` : ''}`, id: `talnet_${tenant}_${board}` };
};
const careerUrl = (slug) => { const p = parts(slugOf(slug)); return `${p.base}/candidate/jobboard/vacancy/${p.board}/adv/`; };

const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ''; };

/** The board's Atom feed: {company, title, rows: [{id, url, title, postedAt, location}]}, or null when it is not one. */
function parseFeed(xml) {
  const x = str(xml);
  if (!/<feed\b/.test(x)) return null;
  const head = x.split('<entry')[0];
  const company = plain(decodeEntities(tag(tag(head, 'author'), 'name'))) || null;
  const title = plain(decodeEntities(tag(head, 'title'))) || null;
  const rows = [];
  const seen = new Set();
  for (const m of x.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const url = decodeEntities((e.match(/<link\b[^>]*href="([^"]+)"/) || [])[1] || '');
    const id = (url.match(/\/opp\/(\d+)/) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const content = decodeEntities(tag(e, 'content'));
    rows.push({
      id, url, title: plain(decodeEntities(tag(e, 'title'))), postedAt: isoOrNull(tag(e, 'published').trim()),
      location: plain((content.match(/Location:([\s\S]*?)(?:<br\s*\/?>|$)/i) || [])[1]) || null,
    });
  }
  return { company, title, rows };
}

/** The posting page's fields in page order: [{label, html}]; null when the page has none. */
function parseJob(html) {
  const h = str(html);
  const fields = [];
  for (const m of h.matchAll(/<span class="hform_lbl_text"\s*>([\s\S]*?)<\/span>/g)) {
    const at = h.slice(m.index).search(/<div\b[^>]*class="form-control-static"/);
    if (at < 0 || at > 3000) continue; // the value follows its label closely; further off it is another field's
    const value = inner(element(h, m.index + at)).trim();
    const label = plain(m[1]);
    if (label && plain(value)) fields.push({ label, html: value });
  }
  return fields.length ? fields : null;
}

const SKIP_LABEL = /^(title|job title|location|closing date|reference|vacancy id|job id|salary|contract type|working pattern|grade)\b/i;

function toJob(row, slug, fields = null) {
  const list = fields || [];
  const get = (re) => { const f = list.find((x) => re.test(x.label)); return f ? plain(f.html) : null; };
  // The text: the description field when the form names one, else every long field, each under its label.
  const main = list.find((x) => /description|about the role|role (summary|overview)|job (summary|purpose)/i.test(x.label));
  const long = list.filter((x) => !SKIP_LABEL.test(x.label) && plain(x.html).length >= 200);
  const text = long.length > 1 ? long.map((x) => `<h3>${x.label}</h3>\n${x.html}`).join('\n') : (main || long[0] || {}).html || '';
  const type = get(/contract type|employment type|working pattern|job type/i);
  return {
    external_id: `${parts(slug).id}_${row.id}`,
    title: row.title,
    department: get(/^(department|division|business area|team|function)\b/i),
    location: row.location || get(/^location\b/i),
    workplace_type: null,
    employment_type: type && type.length <= 60 ? type : null,
    description: htmlOrNull(text),
    url: row.url,
    posted_at: row.postedAt,
    raw_data: { job_id: Number(row.id), slug, closing: get(/closing date/i), salary: get(/^salary\b/i) },
  };
}

/** The board's feed, or null when the tenant has no such board under that portal. */
async function readFeed(slug) {
  const p = parts(slug);
  const r = await request(`${p.base}/candidate/jobboard/vacancy/${p.board}/feed`, { accept: 'application/atom+xml,application/xml;q=0.9,*/*;q=0.8' });
  if (r.status === 200 && !/\/feed(?:[?#]|$)/.test(r.url)) return null;
  mustBeOk('tal.net', r, `job board "${slug}"`);
  const feed = parseFeed(r.text);
  if (!feed) throw new Error('tal.net unexpected page (retry)');
  return feed;
}

/**
 * The boards a tenant's portal links from its home page: [{slug, title, company, ids}], `ids` being the
 * posting ids on the board. `portal` is the "appcentre-N" of a posting link, or empty for the tenant's
 * front door. A board that also answers without the portal gets the short slug, so one board has one
 * name however it was found.
 */
async function boardsOf(tenant, portal = null) {
  const t = str(tenant).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(t) || VENDOR_HOSTS.has(t)) throw new Error(`tal.net HTTP 404 (not found): bad tenant "${tenant}"`);
  const r = await request(`https://${t}.tal.net${portal ? `/vx/${portal}` : ''}/candidate`);
  mustBeOk('tal.net', r, `candidate site "${t}"`);
  const found = new Map();
  for (const m of r.text.matchAll(/(?:\/(appcentre-[a-z0-9]+))?(?:\/brand-\d+)?\/candidate\/jobboard\/vacancy\/(\d+)/g)) {
    if (!found.has(m[2])) found.set(m[2], m[1] || portal || null);
  }
  const out = [];
  for (const [board, where] of found) {
    let slug = `${t}/${board}`;
    let feed = await readFeed(slug);
    if (!feed && where) { slug = `${t}/${where}/${board}`; feed = await readFeed(slug); }
    if (feed) out.push({ slug, title: feed.title, company: feed.company, ids: feed.rows.map((x) => x.id) });
  }
  return out;
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  const feed = await readFeed(slug);
  if (!feed) throw new Error(`tal.net HTTP 404 (not found): no job board "${slug}"`);
  const jobs = await withDetails('tal.net', feed.rows, opts, {
    keyOf: (row) => `${parts(slug).id}_${row.id}`,
    detail: async (row) => {
      const d = await request(row.url);
      if (d.status === 404 || d.status === 410) return 'GONE';
      return d.status === 200 ? parseJob(d.text) : null;
    },
    toJob: (row, fields) => toJob(row, slug, fields),
  });
  return { jobs, meta: { companyName: feed.company, capped: false } };
}

/** Full text of one posting for the description backfill: HTML, or 'SKIP' when it is gone or has none. */
async function fetchDescription(url) {
  const u = str(url);
  if (!/^https?:\/\/[a-z0-9-]+\.tal\.net\/.*\/opp\/\d+/i.test(u)) return 'SKIP';
  const r = await request(u);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`tal.net HTTP ${r.status} (retry)`);
  return toJob({ id: '0', title: '', url: u }, 'x/1', parseJob(r.text)).description || 'SKIP';
}

module.exports = { fetchJobs, fetchDescription, toJob, slugOf, careerUrl, parseFeed, parseJob, boardsOf, fetchTimeoutMs, wantsStoredState: true };
