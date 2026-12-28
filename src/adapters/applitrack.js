'use strict';
// AppliTrack adapter (Frontline Education's K-12 hiring product; US school districts). Every district
// is a path on one host: https://www.applitrack.com/{slug}/onlineapp/; slug = the district code.
//
// Read 2026-12-28 with a plain GET (no cookies, no login):
//   GET https://www.applitrack.com/{slug}/onlineapp/jobpostings/Output.asp?all=1
//     -> a script that document.write()s the whole board as HTML (quotes escaped as \'), one block
//        per opening:
//          <ul class='postingsList' id='p{id}_'><table class='title'><tr><td id='wrapword'>{title}</td>
//          ... JobID: {id} ...  then label/value pairs (<span class='label'>Position Type:</span> then
//          <span class='normal'>...</span> values, ended by a blank line): Position Type, Date Posted
//          (M/D/YYYY), Location, Closing Date, and the full text in <span id='DescriptionText{id}_'>.
//     The district's name is in the "Email To A Friend" link ("...opportunity I found at {name}. The
//     position is ...").
//   The answer is the whole board, text included. An unknown district answers 200 with no openings
//   and an "is not a valid" notice, or a 404.
const { stopIfAborted } = require('./stored-state');
const { client, mustBeOk, str, plain, htmlOrNull } = require('./board-kit');

const request = client('AppliTrack', Number(process.env.APPLITRACK_GAP_MS || 1000));
const HOST = 'https://www.applitrack.com';

function slugOf(slug) {
  let s = str(slug).trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?applitrack\.com\/([^/?#]+)\/onlineapp/i);
  if (m) s = m[1];
  else if (/[/:?]/.test(s)) s = '';
  s = s.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,60}$/.test(s)) throw new Error(`AppliTrack HTTP 404 (not found): bad slug "${slug}"`);
  return s;
}
const careerUrl = (slug) => `${HOST}/${slugOf(slug)}/onlineapp/default.aspx?all=1`;
const jobUrl = (slug, id) => `${HOST}/${slug}/onlineapp/jobpostings/view.asp?AppliTrackJobId=${id}`;

/** "4/24/2026" -> "2026-04-24"; null when it is not a date. */
function usDate(s) {
  const m = str(s).match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/** The Output.asp answer -> {company, rows: [{id, title, type, postedAt, location, district, html}]}, or null. */
function parseBoard(body) {
  const h = str(body).replace(/\\'/g, "'").replace(/\\"/g, '"');
  if (!/postingsList|AppliTrack/i.test(h)) return null;
  const company = plain((h.match(/opportunity I found at ([^"<]*?)\.\s+The position is/) || [])[1]) || null;
  const rows = [];
  const seen = new Set();
  const parts = h.split(/<ul class='postingsList'/).slice(1);
  for (const part of parts) {
    const id = (part.match(/JobID:\s*(\d+)/) || [])[1];
    const title = plain((part.match(/id='wrapword'[^>]*>([\s\S]*?)<\/td>/) || [])[1]);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    // A label, then one or more <span class='normal'> values up to the blank line that ends the pair.
    const field = (label) => {
      const m = part.match(new RegExp(`<span class=['"]label['"][^>]*>\\s*${label}:\\s*</span>([\\s\\S]*?)<br\\s*/?>\\s*<br\\s*/?>`, 'i'));
      return (m && plain(m[1])) || null;
    };
    // The text is the hidden block the "Show/Hide" link opens, up to the share links.
    const i = part.search(/<span id='DescriptionText/);
    const text = i < 0 ? '' : part.slice(i).replace(/^<span[^>]*>/, '')
      .split(/<div class='label' align='right'|<div class="addthis_toolbox/)[0]
      .replace(/<img\b[^>]*clear\.gif[^>]*>/gi, '').replace(/'\);\s*document\.write\('/g, '').replace(/(?:\s*<br\s*\/?>|\s*<\/span>)+\s*$/i, '');
    rows.push({
      id, title, type: field('Position Type'), postedAt: usDate(field('Date Posted')), location: field('Location'),
      district: field('District'), closing: field('Closing Date'), html: text.trim(),
    });
  }
  return { company, rows };
}

function toJob(row, slug) {
  return {
    external_id: `applitrack_${slug}_${row.id}`,
    title: row.title,
    department: row.type ? row.type.split('/')[0].trim() || null : null,
    location: row.location || row.district || null,
    workplace_type: null,
    employment_type: null,
    description: htmlOrNull(row.html),
    url: jobUrl(slug, row.id),
    posted_at: row.postedAt,
    raw_data: { job_id: Number(row.id), slug, position_type: row.type, district: row.district, closing: row.closing },
  };
}

async function fetchJobs(rawSlug, opts = {}) {
  const slug = slugOf(rawSlug);
  stopIfAborted(opts, 'AppliTrack');
  const r = await request(`${HOST}/${slug}/onlineapp/jobpostings/Output.asp?all=1`);
  mustBeOk('AppliTrack', r, `district "${slug}"`);
  if (/is not a valid|not\s+found|invalid\s+client/i.test(r.text) && !/postingsList/.test(r.text)) throw new Error(`AppliTrack HTTP 404 (not found): no district "${slug}"`);
  const board = parseBoard(r.text);
  if (!board) throw new Error('AppliTrack unexpected page (retry)');
  return { jobs: board.rows.map((row) => toJob(row, slug)), meta: { companyName: board.company, capped: false } };
}

module.exports = { fetchJobs, toJob, slugOf, careerUrl, parseBoard, usDate };
