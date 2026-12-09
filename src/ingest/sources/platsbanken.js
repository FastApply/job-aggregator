/**
 * Platsbanken: Arbetsförmedlingen's public JobTech search (jobsearch.api.jobtechdev.se), every live
 * Swedish job ad (~40k), open, no key. Same walk as the `platsbanken` source in
 * scripts/pull-aggregators-local.js, as postings for the ingest gate:
 *
 *   { url: application_details.url, company: employer.name,
 *     hint: { org: employer.organization_number, teamtailorHost } }
 *
 * hint.org is the employer's Swedish org number, which is the Visma Recruit board
 * (scripts/lib/nordic-resolve.js). hint.teamtailorHost is set when the apply link is on a careers
 * host that serves a Teamtailor site, so boardFromUrl can name the board.
 *
 * A query pages at most ~2,000 deep, so the catalog is walked per county (the 21 län codes) and a
 * county over the cap is split by halving its publication-date window until each slice fits.
 *
 * Not incremental: the gate needs every live ad's link (a board can lose its last ad, be failed,
 * and post again), and a full walk is ~450 requests. The cursor only lets a restarted run resume
 * the same day's walk: { startedAt, queue: [shard, ...], shard, offset }. A cursor older than
 * STALE_MS is dropped and the walk starts over.
 */
const { request, UA } = require('../http');

const API = 'https://jobsearch.api.jobtechdev.se/search';
const REGIONS = ['01', '03', '04', '05', '06', '07', '08', '09', '10', '12', '13', '14', '17', '18', '19', '20', '21', '22', '23', '24', '25'];
const CAP = 1900;
const FROM = '2020-01-01T00:00:00';
const TO = '2031-01-01T00:00:00';
const PAGE = 100;
const DELAY_MS = 400;
const STALE_MS = 20 * 60 * 60 * 1000;
const CAREERS_HOST = /^https?:\/\/(careers?|jobs?|jobb|karriar|karriär)\./i;
const KNOWN_ATS_HOST = /greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkday(jobs|site)\.com|bamboohr\.com|breezy\.hr|applytojob\.com|rippling\.com|zohorecruit\.|personio\.(de|com)|jobvite\.com|paylocity\.com|pinpointhq\.com|recruitee\.com|teamtailor\.com|comeet\.|icims\.com|oraclecloud\.com|taleo\.net|linkedin\.com/i;

const seed = () => REGIONS.map((r) => `${r}|${FROM}|${TO}`);

/** A county/date slice over the cap splits in two; an hour that still holds more cannot. */
function splitShard(shard) {
  const [region, from, to] = shard.split('|');
  const a = new Date(`${from}Z`).getTime(); const b = new Date(`${to}Z`).getTime();
  if (b - a <= 3600 * 1000) return null;
  const mid = new Date(a + Math.floor((b - a) / 2)).toISOString().slice(0, 19);
  return [`${region}|${from}|${mid}`, `${region}|${mid}|${to}`];
}

function pageUrl(shard, offset) {
  const [region, from, to] = shard.split('|');
  const qs = new URLSearchParams({ region, 'published-after': from, 'published-before': to, limit: String(PAGE), offset: String(offset) });
  return `${API}?${qs}`;
}

/** One hit -> one posting (teamtailorHost filled in by the caller). */
function toPosting(h) {
  const url = (h.application_details && h.application_details.url) || null;
  const emp = h.employer || {};
  return { id: h.id, url, company: emp.name || null, hint: { org: emp.organization_number || null } };
}

/** Is this careers host a Teamtailor site? One homepage fetch per host and run. */
function teamtailorProbe({ fetch: fetchImpl, sleep }) {
  const memo = new Map();
  return async (applyUrl) => {
    if (!applyUrl || !CAREERS_HOST.test(applyUrl)) return null;
    let host;
    try { host = new URL(applyUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
    if (KNOWN_ATS_HOST.test(host)) return null;
    if (!memo.has(host)) {
      let tt = false;
      try {
        const html = await request(`https://${host}/`, { headers: { 'user-agent': UA } }, { as: 'text', timeoutMs: 20000, attempts: 2, fetch: fetchImpl, sleep });
        tt = /teamtailor-cdn\.com|teamtailor-production/.test(html || '');
      } catch { /* unreachable host: not something we can crawl either way */ }
      memo.set(host, tt ? host : null);
    }
    return memo.get(host);
  };
}

async function* postings({ cursor, saveCursor = async () => {}, log = () => {}, fetch: fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const fresh = cursor && cursor.queue && now() - new Date(cursor.startedAt).getTime() < STALE_MS;
  const st = fresh ? { ...cursor, queue: [...cursor.queue] } : { startedAt: new Date(now()).toISOString(), queue: seed(), shard: null, offset: 0 };
  if (fresh) log(`platsbanken: resuming a walk started ${st.startedAt}, ${st.queue.length} slices left`);
  const ttHost = teamtailorProbe({ fetch: fetchImpl, sleep });
  const seen = new Set();
  let pages = 0; let ads = 0;
  for (;;) {
    if (!st.shard) {
      if (!st.queue.length) break;
      st.shard = st.queue.shift(); st.offset = 0;
    }
    const d = await request(pageUrl(st.shard, st.offset), { headers: { accept: 'application/json' } }, { timeoutMs: 120000, fetch: fetchImpl, sleep });
    pages++;
    const total = (d.total && d.total.value) || 0;
    const halves = st.offset === 0 && total > CAP ? splitShard(st.shard) : null;
    if (halves) {
      st.queue.unshift(...halves); st.shard = null;
      continue;
    }
    const hits = d.hits || [];
    for (const h of hits) {
      if (seen.has(h.id)) continue; // slices share their boundary second
      seen.add(h.id); ads++;
      const p = toPosting(h);
      p.hint.teamtailorHost = await ttHost(p.url);
      yield p;
    }
    const more = hits.length === PAGE && st.offset + PAGE < Math.min(total, CAP + PAGE);
    if (more) st.offset += PAGE;
    else {
      st.shard = null;
      await saveCursor(st); // a finished slice: a restart resumes after it
    }
    if (pages % 50 === 0) log(`platsbanken: ${pages} pages, ${ads} ads, ${st.queue.length} slices queued`);
    await sleep(DELAY_MS);
  }
  log(`platsbanken: walked ${pages} pages, ${ads} ads`);
  await saveCursor(null, { done: true });
}

module.exports = { name: 'platsbanken', postings, toPosting, splitShard, pageUrl, seed,
  loginHelp: 'Platsbanken needs no login; a 401/403 means JobTech changed its API access (jobtechdev.se).' };
