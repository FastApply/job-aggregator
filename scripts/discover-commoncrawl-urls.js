#!/usr/bin/env node
/**
 * Pull company slugs for the PATH-style ATS out of Common Crawl's URL index (CDX API).
 *
 * WHY. discover-commoncrawl-hosts.sh finds tenants that live on their own subdomain. Greenhouse,
 * Lever, Ashby, Workable, SmartRecruiters, Jobvite, Rippling and Paylocity put the tenant in the
 * PATH of one shared host (job-boards.greenhouse.io/{slug}), so the host graph cannot see them.
 * The URL index lists every page each monthly crawl fetched, so paging through it per host yields
 * every tenant that crawl happened to visit. Crawls sample different pages, so walking the last
 * CRAWLS monthly indexes finds far more than one.
 *
 * Free, no account. The index server is shared and flaky (502/504 on big hosts), so requests are
 * sequential, retried with backoff, and a host whose page count times out is split by the first
 * character of the path. Progress is checkpointed per (crawl, host, page), so a stopped run resumes.
 *
 * Output: a schema-2 slugs.json (the shape import-fleet-slugs.js reads). Unprobed — import with
 * PROBE=1.
 *
 *   node scripts/discover-commoncrawl-urls.js out/cc-urls        # last 12 crawls
 *   CRAWLS=3 HOSTS=jobs.lever.co node scripts/discover-commoncrawl-urls.js out/cc-urls
 */
const fs = require('fs');
const path = require('path');

const OUT = process.argv[2] || 'out/cc-urls';
const CRAWLS = parseInt(process.env.CRAWLS || '12', 10);
const ONLY_HOSTS = process.env.HOSTS ? new Set(process.env.HOSTS.split(',')) : null;
const DELAY_MS = parseInt(process.env.DELAY_MS || '1500', 10);
const UA = { 'user-agent': 'fastapply-board-discovery/1.0 (job board research; contact via fastapply.co)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Path segments that are never a tenant on these hosts.
const NOT_TENANT = new Set(['', 'embed', 'v1', 'api', 'j', 'static', 'assets', 'favicon.ico', 'robots.txt', 'sitemap.xml',
  'search', 'jobs', 'login', 'signin', 'signup', 'oauth', 'auth', 'widget', 'widgets', 'careers', 'cdn-cgi', 'public',
  'images', 'js', 'css', 'fonts', 'healthcheck', 'health', 'status', '_next', 'packs', 'undefined', 'null', 'www']);
const seg = (u, i) => { try { return decodeURIComponent(new URL(u).pathname.split('/')[i + 1] || ''); } catch { return ''; } };
const okSlug = (s) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s) && !NOT_TENANT.has(s.toLowerCase());

// host -> { key (importer MAP key), slug(url) -> slug or null }
const HOSTS = {
  'boards.greenhouse.io':        { key: 'greenhouse', slug: (u) => { if (seg(u, 0) === 'embed') { try { return new URL(u).searchParams.get('for'); } catch { return null; } } return seg(u, 0); } },
  'job-boards.greenhouse.io':    { key: 'greenhouse', slug: (u) => seg(u, 0) },
  'boards.eu.greenhouse.io':     { key: 'greenhouse', slug: (u) => seg(u, 0) },
  'job-boards.eu.greenhouse.io': { key: 'greenhouse', slug: (u) => seg(u, 0) },
  'jobs.lever.co':               { key: 'lever',      slug: (u) => seg(u, 0) },
  'jobs.eu.lever.co':            { key: 'lever',      slug: (u) => seg(u, 0) },
  'jobs.ashbyhq.com':            { key: 'ashby',      slug: (u) => seg(u, 0) },
  'apply.workable.com':          { key: 'workable',   slug: (u) => seg(u, 0) },
  'careers.smartrecruiters.com': { key: 'smartrecruiters', slug: (u) => seg(u, 0) },
  'jobs.smartrecruiters.com':    { key: 'smartrecruiters', slug: (u) => seg(u, 0) },
  'jobs.jobvite.com':            { key: 'jobvite',    slug: (u) => seg(u, 0) },
  'ats.rippling.com':            { key: 'rippling',   slug: (u) => seg(u, 0) },
  // /recruiting/jobs/All/{uuid}[/...] — the uuid is the tenant
  'recruiting.paylocity.com':    { key: 'paylocity',  slug: (u) => { const m = /\/recruiting\/jobs\/All\/([0-9a-f-]{36})/i.exec(u); return m ? m[1].toLowerCase() : null; } },
};

async function get(url, tries = 6) {
  let wait = 5000;
  for (let a = 0; a < tries; a++) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(180000) });
      if (res.ok) return await res.text();
      if (res.status === 404) return '';                          // host absent from this crawl
      if (![429, 500, 502, 503, 504].includes(res.status)) throw new Error(`HTTP ${res.status}`);
    } catch (e) { if (a === tries - 1) throw e; }
    await sleep(wait); wait = Math.min(wait * 2, 120000);
  }
  throw new Error(`gave up on ${url}`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const ckptFile = path.join(OUT, 'checkpoint.json');
  const found = {};                                               // key -> Map(lower -> slug)
  const ckpt = fs.existsSync(ckptFile) ? JSON.parse(fs.readFileSync(ckptFile, 'utf8')) : { done: [], slugs: {} };
  for (const [k, list] of Object.entries(ckpt.slugs)) found[k] = new Map(list.map((s) => [s.toLowerCase(), s]));
  const done = new Set(ckpt.done);
  const save = () => {
    ckpt.done = [...done];
    ckpt.slugs = Object.fromEntries(Object.entries(found).map(([k, m]) => [k, [...m.values()]]));
    fs.writeFileSync(ckptFile, JSON.stringify(ckpt));
  };
  const add = (host, lines) => {
    const h = HOSTS[host]; let n = 0;
    for (const line of lines.split('\n')) {
      if (!line) continue;
      let u; try { u = JSON.parse(line).url; } catch { continue; }
      const s = h.slug(u);
      if (!s || !okSlug(s)) continue;
      const m = (found[h.key] ||= new Map());
      if (!m.has(s.toLowerCase())) { m.set(s.toLowerCase(), s); n++; }
    }
    return n;
  };

  const crawls = JSON.parse(await get('https://index.commoncrawl.org/collinfo.json')).slice(0, CRAWLS);
  console.log(`${crawls.length} crawls: ${crawls.map((c) => c.id).join(', ')}`);

  for (const c of crawls) {
    for (const host of Object.keys(HOSTS)) {
      if (ONLY_HOSTS && !ONLY_HOSTS.has(host)) continue;
      // Try the whole host; if its page count will not come back, split by first path character.
      const scopes = [`${host}/*`];
      const tag0 = `${c.id}|${host}/*`;
      let pagesInfo = null;
      if (!done.has(tag0)) {
        try { pagesInfo = JSON.parse(await get(`${c['cdx-api']}?url=${encodeURIComponent(scopes[0])}&showNumPages=true`, 3)); }
        catch { scopes.length = 0; for (const ch of 'abcdefghijklmnopqrstuvwxyz0123456789') scopes.push(`${host}/${ch}`); }
      }
      for (const scope of scopes) {
        const tag = `${c.id}|${scope}`;
        if (done.has(tag)) continue;
        const isPrefix = !scope.endsWith('*');
        const q = `url=${encodeURIComponent(scope)}${isPrefix ? '&matchType=prefix' : ''}`;
        let info = scope === scopes[0] && pagesInfo ? pagesInfo : null;
        try { info ||= JSON.parse(await get(`${c['cdx-api']}?${q}&showNumPages=true`)); }
        catch (e) { console.log(`  ${c.id} ${scope}: page count failed (${e.message}) — will retry next run`); continue; }
        let added = 0; let ok = true;
        for (let p = 0; p < (info.pages || 0); p++) {
          const ptag = `${tag}|${p}`;
          if (done.has(ptag)) continue;
          try { added += add(host, await get(`${c['cdx-api']}?${q}&output=json&fl=url&page=${p}`, isPrefix ? 6 : 3)); done.add(ptag); save(); }
          catch (e) { console.log(`  ${c.id} ${scope} page ${p}: ${e.message} — will retry next run`); ok = false; }
          await sleep(DELAY_MS);
        }
        if (ok) { done.add(tag); save(); }
        else if (!isPrefix) {
          // the whole-host page would not come back: redo this host in first-character slices,
          // which the server can answer. The loop picks the new scopes up as it iterates.
          done.add(tag); save();
          for (const ch of 'abcdefghijklmnopqrstuvwxyz0123456789') scopes.push(`${host}/${ch}`);
          console.log(`  ${c.id} ${scope}: splitting into prefixes`);
        }
        console.log(`  ${c.id} ${scope}: ${info.pages || 0} pages, +${added} new slugs`);
        await sleep(DELAY_MS);
      }
    }
  }

  const ats = {}; const counts = {};
  for (const k of Object.keys(found).sort()) { ats[k] = [...found[k].values()].sort(); counts[k] = { live: ats[k].length, gone: 0 }; }
  fs.writeFileSync(path.join(OUT, 'slugs.json'), JSON.stringify({ schema: 2, generated_at: new Date().toISOString().slice(0, 10),
    source: `Common Crawl URL index, ${crawls.map((c) => c.id).join(',')}; unprobed — import with PROBE=1`, counts, ats, gone: {} }, null, 1));
  console.log('\nplatform          slugs'); for (const k of Object.keys(ats)) console.log(`${k.padEnd(16)} ${String(ats[k].length).padStart(6)}`);
  console.log(`-> ${path.join(OUT, 'slugs.json')}`);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
