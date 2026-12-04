/**
 * Työmarkkinatori: Finland's public job-ad search (tyomarkkinatori.fi), open, no key, as postings
 * for the ingest gate: { url: applicationUrl.values (fi | en | sv | first), company: employer.name
 * | ownerName }. Same calls as scripts/pull-tyomarkkinatori.js.
 *
 * It pages 90 ads at a time and stops at page 101, so one walk sees about 9,100 of the ~10,800 live
 * ads; run daily and the newest ads are always among them.
 *
 * Not incremental: the search has no change feed and no "since" filter, and a walk is ~100 requests
 * (a few minutes). The cursor is unused.
 */
const { request } = require('../http');

const API = 'https://tyomarkkinatori.fi/api/jobpostingfulltext/search/v1/search';
const PAGE = 90;
const DELAY_MS = 1500;

function toPosting(a) {
  const v = (a.applicationUrl && a.applicationUrl.values) || {};
  const url = v.fi || v.en || v.sv || Object.values(v)[0] || null;
  const e = a.employer || {};
  const company = e.name || (e.ownerName && (e.ownerName.fi || Object.values(e.ownerName)[0])) || null;
  return { id: a.id, url, company };
}

async function* postings({ log = () => {}, fetch: fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const seen = new Set();
  let n = 0; let total = null; let p = 0;
  for (;; p++) {
    const d = await request(API, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '', paging: { pageNumber: p, pageSize: PAGE } }),
    }, { timeoutMs: 60000, nullOn: [400, 404], fetch: fetchImpl, sleep }); // 400/404: past the last page served
    if (!d) break;
    total = d.totalElements;
    for (const a of d.content || []) {
      if (seen.has(a.id)) continue;
      seen.add(a.id); n++;
      yield toPosting(a);
    }
    if (p + 1 >= d.totalPages || !(d.content || []).length) break;
    await sleep(DELAY_MS);
  }
  if (n === 0) throw new Error('tyomarkkinatori: no ads fetched');
  log(`tyomarkkinatori: total ${total} | fetched ${n} ads | pages ${p + 1}`);
}

module.exports = { name: 'tyomarkkinatori', postings, toPosting,
  loginHelp: 'Työmarkkinatori needs no login; a 401/403 means its search API now requires access (tyomarkkinatori.fi).' };
