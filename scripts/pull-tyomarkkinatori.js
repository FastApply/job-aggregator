#!/usr/bin/env node
/**
 * Finland's public job-ad search (Työmarkkinatori, tyomarkkinatori.fi) -> apply links as JSONL, for
 * discover-boards-from-urls.js. One line per ad: {id, url, company}.
 *
 * The search is open (no key). It pages 90 ads at a time and stops at page 101, so one walk sees
 * about 9,100 of the ~10,800 live ads; run daily and the newest ads are always among them.
 *
 *   node scripts/pull-tyomarkkinatori.js out/finland-tyomarkkinatori.jsonl
 */
const fs = require('fs');

const OUT = process.argv[2] || 'out/finland-tyomarkkinatori.jsonl';
const API = 'https://tyomarkkinatori.fi/api/jobpostingfulltext/search/v1/search';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function page(n) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(API, {
        method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({ query: '', paging: { pageNumber: n, pageSize: 90 } }), signal: AbortSignal.timeout(60000),
      });
      if (res.ok) return res.json();
      if (res.status === 400 || res.status === 404) return null; // past the last page the API serves
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(5000 * attempt);
    }
  }
}

(async () => {
  const tmp = `${OUT}.tmp`;
  const out = fs.createWriteStream(tmp);
  const seen = new Set();
  let n = 0; let withUrl = 0; let total = null; let p = 0;
  for (;; p++) {
    const d = await page(p);
    if (!d) break;
    total = d.totalElements;
    for (const a of d.content || []) {
      if (seen.has(a.id)) continue;
      seen.add(a.id); n++;
      const v = (a.applicationUrl && a.applicationUrl.values) || {};
      const url = v.fi || v.en || v.sv || Object.values(v)[0] || null;
      const company = (a.employer && (a.employer.name || (a.employer.ownerName && (a.employer.ownerName.fi || Object.values(a.employer.ownerName)[0])))) || null;
      if (url) withUrl++;
      out.write(`${JSON.stringify({ id: a.id, url, company })}\n`);
    }
    if (p + 1 >= d.totalPages || !(d.content || []).length) break;
    await sleep(1500);
  }
  await new Promise((r) => out.end(r));
  if (n === 0) { fs.unlinkSync(tmp); console.error('no ads fetched; keeping the previous file'); process.exit(1); }
  fs.renameSync(tmp, OUT);
  console.log(`tyomarkkinatori: total ${total} | fetched ${n} ads | with apply link ${withUrl} | pages ${p + 1}`);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
