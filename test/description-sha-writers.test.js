'use strict';
// Every writer that puts a job's text into Postgres must record its hash (description_sha1): the
// enrichment lanes find texts by it, so a text stored without one is never enriched. On 2026-12-14
// two writers (the laptop promote cron and the Workable marketplace crawl) left ~3,500 jobs a day
// without it. A new writer that inserts description into jobs must write the hash too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Writes only a local SQLite file; its rows reach prod through the promote scripts, which hash.
const LOCAL_ONLY = new Set(['scripts/fetch-liftmycv.js']);

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
}

test('every file that inserts a description into jobs also writes description_sha1', () => {
  const root = path.join(__dirname, '..');
  const missing = [];
  for (const abs of [...files(path.join(root, 'src')), ...files(path.join(root, 'scripts'))]) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const src = fs.readFileSync(abs, 'utf8');
    if (!/INSERT INTO jobs\b/.test(src) || !/\bdescription\b/.test(src) || LOCAL_ONLY.has(rel)) continue;
    if (!/description_sha1|descriptionSha1/.test(src)) missing.push(rel);
  }
  assert.deepEqual(missing, []);
});
