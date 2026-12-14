'use strict';
// Product rule (2026-12-14): job boards are a source of EMPLOYERS. For a posting on a platform we
// crawl, the board becomes a company and our crawler fetches its jobs; the board's copy of the job
// is never stored, and no company on a platform we do not crawl enters the database.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const conn = path.resolve(__dirname, '../src/db/connection.js');
const crawl = path.resolve(__dirname, '../src/tasks/demand-crawl.js');

/** demand-crawl with a fake database: `held` answers the (ats, slug) lookup. */
function withCrawler(held, fn) {
  const sqls = [];
  const query = async (sql, params) => {
    sqls.push({ sql, params });
    if (/^\s*SELECT id FROM companies/.test(sql)) return { rows: held ? [{ id: 9 }] : [] };
    if (/INSERT INTO companies/.test(sql)) return { rows: [{ id: 10 }] };
    return { rows: [] };
  };
  const saved = [conn, crawl].map((k) => require.cache[k]);
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: { query, closeDb: async () => {} } };
  delete require.cache[crawl];
  return (async () => {
    try { return await fn(require(crawl).upsertNormalized, sqls); } finally {
      [conn, crawl].forEach((k, i) => { if (saved[i]) require.cache[k] = saved[i]; else delete require.cache[k]; });
    }
  })();
}

const POSTING = {
  externalId: 'lm-1', source: 'liftmycv', atsHint: 'greenhouse', company: 'Acme', title: 'Engineer', location: 'Remote',
  applyUrl: 'https://boards.greenhouse.io/acme/jobs/111', jobUrl: 'https://boards.greenhouse.io/acme/jobs/111',
};

test('demand crawler: a posting on a board we crawl adds the board, never the job', async () => {
  await withCrawler(false, async (upsert, sqls) => {
    assert.equal(await upsert(POSTING), 1);
    assert.equal(sqls.filter((s) => /INSERT INTO companies/.test(s.sql)).length, 1);
    assert.equal(sqls.filter((s) => /\bjobs\b/.test(s.sql)).length, 0, 'no job read or written');
    const ins = sqls.find((s) => /INSERT INTO companies/.test(s.sql));
    assert.deepEqual(ins.params.slice(2, 5), ['greenhouse', 'acme', 'https://boards.greenhouse.io/acme']);
  });
});

test('demand crawler: a board we already hold is left to its crawl', async () => {
  await withCrawler(true, async (upsert, sqls) => {
    assert.equal(await upsert(POSTING), 0);
    assert.equal(sqls.filter((s) => /INSERT/.test(s.sql)).length, 0);
  });
});

test("demand crawler: an employer's own site (a platform we do not crawl) writes nothing", async () => {
  await withCrawler(false, async (upsert, sqls) => {
    const own = { ...POSTING, atsHint: null, applyUrl: 'https://www.acme-widgets.com/careers/engineer-123', jobUrl: 'https://www.acme-widgets.com/careers/engineer-123' };
    assert.equal(await upsert(own), 0);
    assert.equal(sqls.length, 0, 'not even a lookup');
  });
});

test('aggregator mapper creates companies only', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../scripts/map-aggregators-local.js'), 'utf8');
  assert.doesNotMatch(src, /INSERT INTO jobs/);
  assert.match(src, /SUPPORTED_ATS/);
  assert.match(src, /INSERT INTO companies/);
});

test('promoter refuses companies on platforms we do not crawl', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../scripts/promote-missing-to-prod.js'), 'utf8');
  assert.match(src, /cands\.filter\(\(c\) => isSupportedAts\(c\.ats\) && !done\.has\(c\.local_id\)\)/);
});

test('delete-unsupported-companies: what it keeps, and its two phases', () => {
  const { parseArgs, keptLabels, REASON } = require('../scripts/delete-unsupported-companies');
  const kept = keptLabels();
  for (const a of ['greenhouse', 'workday', 'careerplug', 'oraclecloud', 'grnhse', 'ultipro']) assert.ok(kept.includes(a), a);
  for (const a of ['direct', 'simplify', 'oraclepeoplesoft', 'taleo_rss']) assert.ok(!kept.includes(a), a);
  assert.deepEqual(parseArgs([]), { retire: false, delete: false, confirm: null });
  assert.deepEqual(parseArgs(['--retire', '--confirm=127.0.0.1']), { retire: true, delete: false, confirm: '127.0.0.1' });
  assert.throws(() => parseArgs(['--retire', '--delete']), /separate runs/);
  assert.throws(() => parseArgs(['--confirm=x']), /only goes with/);
  assert.match(REASON, /unsupported platform/);
});
