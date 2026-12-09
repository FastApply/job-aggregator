#!/usr/bin/env node
/**
 * Norway's public job-ad feed (NAV, arbeidsplassen.nav.no) -> active ads' apply links as JSONL, for
 * discover-boards-from-urls.js.
 *
 * The feed is a change log from 2023-06 onward, 1,000 entries a page, linked by next_url, with no
 * jump to the newest page. So the whole log is walked once, keeping each ad's LATEST status, and only
 * ads still ACTIVE get their full entry fetched (that is where applicationUrl and the employer live).
 * Auth is NAV's published public token (GET /api/publicToken), refreshed when it is refused.
 * Resumable: the walk position and per-ad status live in <out>.state.json. A rerun after a finished
 * walk re-reads the last page and follows the log forward, so a daily run only reads what changed;
 * ads no longer ACTIVE are dropped from <out>.
 *
 *   node scripts/pull-nav-feed.js out/norway-nav.jsonl
 *   CONC=4 node scripts/pull-nav-feed.js out/norway-nav.jsonl
 */
const fs = require('fs');
const OUT = process.argv[2] || 'out/norway-nav.jsonl';
const STATE = `${OUT}.state.json`;
const CONC = parseInt(process.env.CONC || '4', 10);
const BASE = 'https://pam-stilling-feed.nav.no';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let token = null;

async function getToken() {
  const t = await (await fetch(`${BASE}/api/publicToken`, { signal: AbortSignal.timeout(20000) })).text();
  token = (t.match(/eyJ[A-Za-z0-9._-]+/) || [])[0];
  if (!token) throw new Error('no public token');
}
async function getJson(path) {
  for (let a = 0; a < 6; a++) {
    if (!token) await getToken();
    let res;
    try { res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) }); }
    catch { await sleep(3000 * (a + 1)); continue; }
    if (res.status === 401 || res.status === 403) { token = null; continue; }
    if (res.status === 429 || res.status >= 500) { await sleep(5000 * (a + 1)); continue; }
    if (!res.ok) return null;
    return res.json();
  }
  throw new Error(`gave up on ${path}`);
}

(async () => {
  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { next: '/api/v1/feed', pages: 0, status: {}, walked: false };
  // 1. walk the change log (a finished walk resumes from its last page: new entries land after it)
  st.walked = false;
  while (!st.walked) {
    const d = await getJson(st.next);
    if (!d) throw new Error(`feed page failed: ${st.next}`);
    for (const it of d.items || []) {
      const fe = it._feed_entry || {};
      st.status[it.id] = fe.status || 'UNKNOWN';
    }
    st.pages++;
    if (st.pages % 25 === 0) {
      fs.writeFileSync(STATE, JSON.stringify(st));
      const last = (d.items || []).slice(-1)[0];
      process.stdout.write(`\r  ${st.pages} pages | ${Object.keys(st.status).length} ads | at ${last ? last.date_modified : '?'}   `);
    }
    if (!d.next_url || !(d.items || []).length) { st.walked = true; break; }
    st.next = d.next_url;
  }
  fs.writeFileSync(STATE, JSON.stringify(st));
  const active = Object.entries(st.status).filter(([, s]) => s === 'ACTIVE').map(([id]) => id);
  console.log(`\nwalked ${st.pages} pages | ${Object.keys(st.status).length} ads | ${active.length} ACTIVE`);

  // 2. full entry for each active ad
  const done = new Set();
  if (fs.existsSync(OUT)) for (const l of fs.readFileSync(OUT, 'utf8').split('\n')) if (l) done.add(JSON.parse(l).id);
  const todo = active.filter((id) => !done.has(id));
  const out = fs.createWriteStream(OUT, { flags: 'a' });
  let i = 0, n = 0, withUrl = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (i < todo.length) {
      const id = todo[i++];
      const d = await getJson(`/api/v1/feedentry/${id}`).catch(() => null);
      const a = d && d.ad_content;
      if (!a) continue;
      const url = a.applicationUrl || a.sourceurl || a.link || null;
      if (url) withUrl++;
      out.write(JSON.stringify({ id, url, company: (a.employer && (a.employer.name || a.employer.orgnr)) || null }) + '\n');
      if (++n % 500 === 0) process.stdout.write(`\r  entries ${n}/${todo.length} | with link ${withUrl}   `);
      await sleep(100);
    }
  }));
  await new Promise((r) => out.end(r));
  const live = new Set(active);
  const kept = fs.readFileSync(OUT, 'utf8').split('\n').filter((l) => l && live.has(JSON.parse(l).id));
  fs.writeFileSync(OUT, kept.length ? `${kept.join('\n')}\n` : '');
  console.log(`\nentries fetched ${n} | with an apply/source link ${withUrl} | ${kept.length} active ads in ${OUT}`);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
