'use strict';
const { describedSet, stopIfAborted } = require('./stored-state');

// A Personio board is read from its XML feed. Some accounts switch the feed off (/xml answers 404)
// while their careers page (<slug>.jobs.personio.com) still lists every opening: on 2026-12-18,
// 275 boards held as failed on "Personio HTTP 404" listed 2,176 jobs that way. When the feed is
// off, the jobs come from the page instead. The page carries them as JSON in its Next.js payload
// ("jobs":[{id, name, main_office, ...}]); the text of each posting is on its own job page, read
// only for postings the board does not already hold with text, one request at a time.

const enc = encodeURIComponent;
const UA = { 'user-agent': 'Mozilla/5.0 (compatible; FastApplyBot/1.0)', accept: 'text/html,application/xhtml+xml' };
const PAGE_GAP_MS = Math.max(0, parseInt(process.env.PERSONIO_PAGE_GAP_MS || '500', 10) || 0);
const DESC_MAX = Math.max(0, parseInt(process.env.PERSONIO_DESC_MAX || '100', 10) || 0);
// Reading the text of up to DESC_MAX postings, PAGE_GAP_MS apart, takes longer than the default fetch timeout.
const fetchTimeoutMs = 10 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One queue for the process: every careers and job page is on the same Personio host.
let nextAt = 0;
async function turn() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + PAGE_GAP_MS;
  if (at > now) await sleep(at - now);
}

const jobUrl = (slug, id) => `https://${enc(slug)}.jobs.personio.de/job/${id}?language=en`;
const pageUrl = (slug) => `https://${enc(slug)}.jobs.personio.com/?language=en`;
const onPersonio = (url) => /^https:\/\/[^/]+\.jobs\.personio\.(?:de|com)(?:[/?#]|$)/i.test(String(url || ''));

function parseFeed(xml, clientname) {
  const jobs = [];
  const positionRegex = /<position>([\s\S]*?)<\/position>/g;
  let match;

  while ((match = positionRegex.exec(xml)) !== null) {
    const pos = match[1];
    const get = (tag) => {
      const m = pos.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
      return m ? m[1].trim() : null;
    };

    // Extract all CDATA job description sections and concatenate
    const descParts = [];
    const descRegex = /<jobDescription>[\s\S]*?<name>([^<]*)<\/name>[\s\S]*?<value>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/value>[\s\S]*?<\/jobDescription>/g;
    let descMatch;
    while ((descMatch = descRegex.exec(pos)) !== null) {
      const sectionName = descMatch[1].trim();
      const sectionHtml = descMatch[2].trim();
      if (sectionHtml) {
        descParts.push(`<h3>${sectionName}</h3>${sectionHtml}`);
      }
    }

    const id = get('id');
    const name = get('name');
    const department = get('department');
    const office = get('office');
    const schedule = get('schedule');
    const employmentType = get('employmentType');
    const createdAt = get('createdAt');
    const subcompany = get('subcompany');
    const seniority = get('seniority');

    jobs.push({
      external_id: `personio_${id}`,
      title: name,
      department,
      location: office || 'Remote',
      workplace_type: null,
      employment_type: schedule || employmentType || null,
      salary_min: null,
      salary_max: null,
      salary_currency: null,
      salary_interval: null,
      description: descParts.length > 0 ? descParts.join('\n') : null,
      url: jobUrl(clientname, id),
      posted_at: createdAt || null,
      raw_data: { id, name, department, office, schedule, employmentType, seniority, subcompany },
    });
  }
  return jobs;
}

/** The Next.js flight payload of a page (every self.__next_f.push([1,"..."]) string, decoded, in order). */
function flightPayload(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  let s = '';
  while ((m = re.exec(String(html || '')))) {
    try { s += JSON.parse(m[1]); } catch { /* a chunk that is not a JSON string adds nothing */ }
  }
  return s;
}

/** The JSON array that starts at text[start] ('['), cut out by matching brackets outside strings; null when unbalanced. */
function arrayAt(text, start) {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');
}

/**
 * The postings a careers page lists, as the page's own job objects ({id, name, main_office, ...}),
 * or null when the page carries no job list at all. An empty array is a careers page with no openings.
 */
function parseCareersPage(html) {
  const payload = flightPayload(html);
  const re = /"jobs":\[/g;
  let m;
  let found = null;
  while ((m = re.exec(payload))) {
    const raw = arrayAt(payload, m.index + m[0].length - 1);
    if (!raw) continue;
    let arr;
    try { arr = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    const jobs = arr.filter((j) => j && typeof j === 'object' && /^\d+$/.test(String(j.id)) && typeof j.name === 'string');
    if (arr.length && !jobs.length) continue; // some other "jobs" list
    found = found || [];
    for (const j of jobs) if (!found.some((f) => String(f.id) === String(j.id))) found.push(j);
  }
  if (found) return found;
  // No payload list: the rendered links still name each posting.
  const links = [...String(html || '').matchAll(/<a[^>]*class="[^"]*\bjob-box\b[^"]*"[^>]*href="\/job\/(\d+)[^"]*"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/g)];
  if (links.length) return links.map((l) => ({ id: l[1], name: decodeEntities(l[2].replace(/<[^>]*>/g, '').trim()) }));
  return null;
}

/** The <div ...> that starts at html[start], with its matching </div>; null when unbalanced. */
function divAt(html, start) {
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') depth--;
    else depth++;
    if (depth === 0) return html.slice(start, m.index + m[0].length);
  }
  return null;
}

/** A job page's text: each section's title and body, as the feed gives it (<h3>title</h3>body); null when the page has none. */
function parseJobPage(html) {
  const h = String(html || '');
  const parts = [];
  const re = /<h2[^>]*\bdetail-block-title\b[^>]*>([\s\S]*?)<\/h2>\s*(?=<div[^>]*\bdetail-block-description\b)/g;
  let m;
  while ((m = re.exec(h))) {
    const block = divAt(h, m.index + m[0].length);
    if (!block) continue;
    const body = block.replace(/^<div\b[^>]*>/i, '').replace(/<\/div>$/i, '').trim();
    if (body.replace(/<[^>]*>/g, '').trim()) parts.push(`<h3>${m[1].replace(/<[^>]*>/g, '').trim()}</h3>${body}`);
  }
  return parts.length ? parts.join('\n') : null;
}

async function getPage(url, opts) {
  await turn();
  stopIfAborted(opts, 'Personio');
  const res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const html = res.ok ? await res.text() : '';
  return { status: res.status, url: res.url || url, html };
}

/** One careers-page job object as a posting; the caller fills in its text. */
function pageJob(clientname, j) {
  const id = String(j.id);
  const offices = Array.isArray(j.offices) ? j.offices.map((o) => o && o.name).filter(Boolean) : [];
  const office = j.main_office || offices[0] || null;
  return {
    external_id: `personio_${id}`,
    title: j.name,
    department: j.department || null,
    location: office || 'Remote',
    workplace_type: null,
    employment_type: j.schedule || j.employment_type || null,
    salary_min: null,
    salary_max: null,
    salary_currency: null,
    salary_interval: null,
    description: null,
    url: jobUrl(clientname, id),
    posted_at: j.published_at || j.created_at || null,
    raw_data: {
      id, name: j.name, department: j.department || null, office, offices, schedule: j.schedule || null,
      employmentType: j.employment_type || null, seniority: j.seniority || null, subcompany: j.subcompany || null,
      source: 'careers_page',
    },
  };
}

/** The feed is off: read the careers page, then the text of the postings not yet held with it. */
async function fetchFromPage(clientname, opts) {
  const page = await getPage(pageUrl(clientname), opts);
  if (page.status === 429) throw new Error('Personio HTTP 429 (retry)');
  if (page.status === 404 || page.status === 410) throw new Error('Personio HTTP 404');
  if (page.status !== 200) throw new Error(`Personio careers page HTTP ${page.status} (retry)`);
  // Redirected off Personio (the account is closed and points at the company site): no board.
  if (!onPersonio(page.url)) throw new Error('Personio HTTP 404');
  const listed = parseCareersPage(page.html);
  if (!listed) throw new Error('Personio careers page unreadable (retry)');

  const described = describedSet(opts);
  const jobs = listed.map((j) => pageJob(clientname, j));
  let read = 0;
  for (const job of jobs) {
    if (described.has(job.external_id) || read >= DESC_MAX) continue;
    let r;
    try {
      r = await getPage(job.url, opts);
    } catch (e) {
      if (/crawl aborted/.test(e.message)) throw e;
      continue; // this posting's text is read on a later crawl
    }
    read++;
    if (r.status === 429) break; // throttled: the rest are read on a later crawl
    if (r.status === 200) job.description = parseJobPage(r.html);
  }
  const named = jobs.find((j) => j.raw_data.subcompany);
  return { jobs, meta: { companyName: named ? named.raw_data.subcompany : null } };
}

async function fetchJobs(clientname, opts = {}) {
  const res = await fetch(
    `https://${enc(clientname)}.jobs.personio.de/xml`,
    { signal: AbortSignal.timeout(15000) }
  );
  if (res.status === 404) return fetchFromPage(clientname, opts);
  if (!res.ok) throw new Error(`Personio HTTP ${res.status}`);
  const jobs = parseFeed(await res.text(), clientname);
  return {
    jobs,
    meta: {
      companyName: jobs.length > 0 ? jobs[0].raw_data.subcompany : null,
    },
  };
}

/** The text of one posting, for the description backfill; 'SKIP' when the page has none or is gone. */
async function fetchDescription(url) {
  if (!onPersonio(url) || !/\/job\/\d+/.test(String(url))) return 'SKIP';
  const r = await getPage(url);
  if (r.status === 404 || r.status === 410) return 'SKIP';
  if (r.status !== 200) throw new Error(`Personio HTTP ${r.status} (retry)`);
  return parseJobPage(r.html) || 'SKIP';
}

module.exports = {
  fetchJobs, fetchDescription, parseFeed, parseCareersPage, parseJobPage, pageJob, flightPayload,
  fetchTimeoutMs, wantsStoredState: true,
};
