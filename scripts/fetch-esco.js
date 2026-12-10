#!/usr/bin/env node
'use strict';
/**
 * Download the ESCO skills and occupations vocabulary from the public ESCO API
 * (https://ec.europa.eu/esco/api, no key) into one compact JSON file.
 *
 *   node scripts/fetch-esco.js [--out ~/agg-logs/esco] [--version v1.2.1]
 *
 * Pages are cached in <out>/pages, so a rerun only fetches what is missing. Polite: one request
 * at a time, one second apart, retries with backoff. About 165 requests (100 per page, the API
 * maximum). Writes <out>/esco-<version>.json:
 *   { version, fetchedAt,
 *     skills:      [{ uri, label, labels: {lang: preferred}, alt: {lang: [..]}, type, reuse }],
 *     occupations: [{ uri, label, code, isco08, labels, alt, essential: [uri], optional: [uri] }] }
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg('out', path.join(os.homedir(), 'agg-logs', 'esco'));
const VERSION = arg('version', 'v1.2.1');
const PAGE = 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(90000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt >= 6) throw err;
      console.error(`${url}: ${err.message}; retry ${attempt}`);
      await sleep(3000 * 2 ** attempt);
    }
  }
}

// The search API's `offset` is a PAGE number, not an item offset (offset=2&limit=100 returns
// items 200-299); treating it as an item offset silently returns empty pages past the second.
async function fetchAll(type) {
  const dir = path.join(OUT, `pages-${VERSION}`, type);
  fs.mkdirSync(dir, { recursive: true });
  const results = [];
  for (let page = 0, pages = Infinity; page < pages; page++) {
    const file = path.join(dir, `page-${String(page).padStart(4, '0')}.json`);
    let body;
    if (fs.existsSync(file)) body = JSON.parse(fs.readFileSync(file, 'utf8'));
    else {
      const url = `https://ec.europa.eu/esco/api/search?type=${type}&language=en&limit=${PAGE}&offset=${page}&full=true&selectedVersion=${VERSION}`;
      body = await getJson(url);
      fs.writeFileSync(file, JSON.stringify(body));
      await sleep(1000);
    }
    pages = Math.ceil(body.total / PAGE);
    const got = body._embedded?.results || [];
    if (!got.length && page < pages) throw new Error(`${type} page ${page} of ${pages} came back empty`);
    results.push(...got);
    if (page % 20 === 0) console.log(`${type}: ${results.length}/${body.total}`);
  }
  if (new Set(results.map((r) => r.uri)).size !== results.length) throw new Error(`${type}: duplicate uris across pages`);
  return results;
}

const uris = (links) => (Array.isArray(links) ? links.map((l) => l.uri).filter(Boolean) : []);
const lastSegment = (links) => (uris(links)[0] || '').split('/').pop() || null;

function compactSkill(r) {
  return {
    uri: r.uri,
    label: r.preferredLabel?.en || r.title,
    labels: r.preferredLabel || {},
    alt: r.alternativeLabel || {},
    type: lastSegment(r._links?.hasSkillType),   // skill/competence | knowledge | language | ...
    reuse: lastSegment(r._links?.hasReuseLevel), // transversal | cross-sector | sector-specific | occupation-specific
  };
}

function compactOccupation(r) {
  const code = r.code || null;
  return {
    uri: r.uri,
    label: r.preferredLabel?.en || r.title,
    code,
    isco08: code && /^\d{4}/.test(code) ? code.slice(0, 4) : null,
    labels: r.preferredLabel || {},
    alt: r.alternativeLabel || {},
    essential: uris(r._links?.hasEssentialSkill),
    optional: uris(r._links?.hasOptionalSkill),
  };
}

async function main() {
  const skills = (await fetchAll('skill')).map(compactSkill);
  const occupations = (await fetchAll('occupation')).map(compactOccupation);
  const file = path.join(OUT, `esco-${VERSION}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: VERSION, fetchedAt: new Date().toISOString(), skills, occupations }));
  console.log(`DONE ${skills.length} skills, ${occupations.length} occupations -> ${file}`);
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
