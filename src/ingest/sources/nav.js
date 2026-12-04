/**
 * NAV: Norway's public job-ad feed (pam-stilling-feed.nav.no, arbeidsplassen.nav.no), as postings
 * for the ingest gate: { url: applicationUrl | sourceurl | link, company: employer.name | orgnr }.
 * Same feed and calls as scripts/pull-nav-feed.js.
 *
 * The feed is a change log from 2023-06 onward, 1,000 entries a page, linked by next_url, with no
 * jump to the newest page. Each run walks the log from the cursor to its end, keeps each ad's
 * LATEST status in that window, and fetches the full entry (where applicationUrl and the employer
 * live) only for ads still ACTIVE.
 *
 * Incremental: the cursor is { next: <path of the last page read> }. The next run re-reads that
 * page and follows the log forward, so a daily run reads only what changed. An ad that was already
 * gated on an earlier run is not yielded again unless it changed. The cursor is saved only after
 * every ACTIVE entry of the window has been yielded (the runner flushes the gate before it writes
 * the cursor), so a crash re-reads the window rather than losing it. The first run has no cursor
 * and walks the whole log.
 *
 * Auth is NAV's published public token (GET /api/publicToken), fetched again when refused.
 */
const { HttpError } = require('../http');

const BASE = 'https://pam-stilling-feed.nav.no';
const FIRST = '/api/v1/feed';
const CONC = 4;
const ENTRY_DELAY_MS = 100;

/** Latest status per ad id over a list of feed pages. */
function statusOf(pages) {
  const status = new Map();
  for (const d of pages) for (const it of d.items || []) status.set(String(it.id), (it._feed_entry && it._feed_entry.status) || 'UNKNOWN');
  return status;
}

/** A feed entry -> a posting, or null when it carries no ad. */
function toPosting(id, d) {
  const a = d && d.ad_content;
  if (!a) return null;
  const url = a.applicationUrl || a.sourceurl || a.link || null;
  return { id, url, company: (a.employer && (a.employer.name || a.employer.orgnr)) || null };
}

function client({ fetch: fetchImpl, sleep }) {
  let token = null;
  async function getToken() {
    const res = await fetchImpl(`${BASE}/api/publicToken`, { signal: AbortSignal.timeout(20000) });
    const t = await res.text();
    if (!res.ok) throw new HttpError(res.status, `${BASE}/api/publicToken`, t);
    token = (t.match(/eyJ[A-Za-z0-9._-]+/) || [])[0];
    if (!token) throw new Error('NAV served no public token');
  }
  // As pull-nav-feed.js: a refused token is fetched again, 429/5xx wait, other 4xx -> null.
  return async function getJson(path) {
    let lastStatus = null;
    for (let a = 0; a < 6; a++) {
      if (!token) await getToken();
      let res;
      try { res = await fetchImpl(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) }); }
      catch { await sleep(3000 * (a + 1)); continue; }
      lastStatus = res.status;
      if (res.status === 401 || res.status === 403) { token = null; continue; }
      if (res.status === 429 || res.status >= 500) { await sleep(5000 * (a + 1)); continue; }
      if (!res.ok) return null;
      return res.json();
    }
    if (lastStatus === 401 || lastStatus === 403) throw new HttpError(lastStatus, `${BASE}${path}`, 'NAV refused its own public token six times (expired or changed token)');
    if (lastStatus === 429) throw new HttpError(429, `${BASE}${path}`, 'rate limited');
    throw new Error(`NAV: gave up on ${path} (last status ${lastStatus || 'network error'})`);
  };
}

async function* postings({ cursor, saveCursor = async () => {}, log = () => {}, fetch: fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const getJson = client({ fetch: fetchImpl, sleep });
  const start = (cursor && cursor.next) || FIRST;
  log(`nav: walking the change log from ${start === FIRST ? 'the start (first run)' : start}`);

  // 1. Walk the change log to its end; only each ad's latest status is kept.
  const status = new Map();
  let path = start; let pages = 0;
  for (;;) {
    const d = await getJson(path);
    if (!d) throw new Error(`NAV feed page failed: ${path}`);
    pages++;
    for (const [id, s] of statusOf([d])) status.set(id, s);
    if (pages % 100 === 0) log(`nav: ${pages} pages, ${status.size} ads`);
    if (!d.next_url || !(d.items || []).length) break;
    path = d.next_url;
  }
  const active = [...status].filter(([, s]) => s === 'ACTIVE').map(([id]) => id);
  log(`nav: ${pages} pages, ${status.size} ads changed, ${active.length} ACTIVE`);

  // 2. The full entry of each ACTIVE ad, CONC at a time, yielded in order.
  let withUrl = 0;
  for (let i = 0; i < active.length; i += CONC) {
    const batch = active.slice(i, i + CONC);
    const entries = await Promise.all(batch.map((id) => getJson(`/api/v1/feedentry/${id}`).catch((e) => {
      if (e instanceof HttpError) throw e; // a refused token or a rate limit stops the run
      return null;
    })));
    for (let j = 0; j < batch.length; j++) {
      const p = toPosting(batch[j], entries[j]);
      if (!p) continue;
      if (p.url) withUrl++;
      yield p;
    }
    if ((i / CONC) % 250 === 0 && i) log(`nav: entries ${i}/${active.length}`);
    await sleep(ENTRY_DELAY_MS);
  }
  log(`nav: ${active.length} active entries, ${withUrl} with a link`);
  await saveCursor({ next: path });
}

module.exports = { name: 'nav', postings, statusOf, toPosting,
  loginHelp: "NAV needs no account: the feed's public token (pam-stilling-feed.nav.no/api/publicToken) was refused. Check NAV's feed docs for a changed token or endpoint." };
