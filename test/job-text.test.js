'use strict';
// A job is shown only with its text (src/utils/job-text.js, 2026-12-11): what counts as text, which
// crawled postings are not stored, the index trigger that brings a job back when its text arrives,
// and the cleanup of rows stored before the rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

delete process.env.DATABASE_URL;
process.env.SANDBOX_REJECT = 'off'; // the sandbox guard is tested elsewhere

const { LATER_TEXT_ATS, hasText, hasTextSql } = require('../src/utils/job-text');

test('hasText: the N/A mark, empty markup and empty templates are not text', () => {
  for (const d of [null, undefined, '', '   ', 'N/A', '<p></p>', '<div>&nbsp;</div>',
    '<span>( Job Number: &nbsp; )</span>', '&nbsp; - &nbsp; ( ) Description &nbsp; &nbsp;']) assert.equal(hasText(d), false, JSON.stringify(d));
  for (const d of ['Enter customer records accurately every day.', '<p>Enter <b>customer</b> records accurately every day.</p>',
    'Vi söker en undersköterska till vår avdelning.']) assert.equal(hasText(d), true, d);
});

test('hasTextSql: one form for aliased and bare queries', () => {
  assert.equal(hasTextSql('j'), "(j.description IS NOT NULL AND j.description NOT IN ('', 'N/A'))");
  assert.equal(hasTextSql('j').replace(/j\./g, ''), hasTextSql(''));
});

test('LATER_TEXT_ATS lists every description fetcher, switched on or not', () => {
  const { ATS_CONFIG, NO_AUTOMATION_ATS } = require('../src/tasks/backfill-descriptions');
  const fetchers = new Set([...Object.keys(ATS_CONFIG), ...Object.keys(NO_AUTOMATION_ATS), 'simplify']);
  assert.deepEqual([...LATER_TEXT_ATS].sort(), [...fetchers].sort());
});

test('SEARCHABLE requires text', () => {
  const { SEARCHABLE } = require('../src/db/repositories/jobs');
  assert.ok(SEARCHABLE.includes(hasTextSql('j')), SEARCHABLE);
});

test('noTextSkip: which crawled postings are not stored', () => {
  const { noTextSkip } = require('../src/db/repositories/jobs');
  const bare = { external_id: 'x', title: 'Clerk' };
  const withText = { ...bare, description: '<p>Enter customer records accurately every day.</p>' };
  assert.equal(noTextSkip(withText, 'paycom', undefined), false, 'text is always stored');
  assert.equal(noTextSkip(bare, 'paycom', undefined), true, 'no fetcher: never gets text');
  assert.equal(noTextSkip(bare, 'dayforce', 'none'), true);
  assert.equal(noTextSkip(bare, 'paycom', 'text'), false, 'the stored text is kept');
  assert.equal(noTextSkip(bare, 'oracle', undefined), false, 'the backfill fetches it later');
  assert.equal(noTextSkip(bare, 'Oracle', 'none'), false);
  assert.equal(noTextSkip(bare, 'workday', 'empty'), true, 'the backfill found it empty: stays retired');
  assert.equal(noTextSkip({ ...bare, description: 'N/A' }, 'oracle', 'empty'), true);
  assert.equal(noTextSkip(withText, 'workday', 'empty'), false, 'the employer added text');
});

test('syncForCompany: a posting without text is not upserted but still counts as present', async () => {
  const calls = [];
  const stored = [
    { id: 10, external_id: 'old-empty', removed_at: null, text_state: 'none' },
    { id: 11, external_id: 'old-text', removed_at: null, text_state: 'text' },
  ];
  async function fakeQuery(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    calls.push({ s, params });
    if (/^SELECT id, external_id, removed_at, CASE WHEN description/.test(s)) return { rows: stored };
    return { rows: [], rowCount: 0 };
  }
  const stub = (rel, exports) => {
    const file = require.resolve(path.join(__dirname, rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  const repoFile = require.resolve('../src/db/repositories/jobs');
  delete require.cache[repoFile];
  stub('../src/db/connection', {
    query: fakeQuery, transaction: (fn) => fn({ query: fakeQuery }), isPostgres: true,
    getDb() {}, closeDb: async () => {}, exec: async () => {}, queryWithTimeout: fakeQuery,
  });
  try {
    const repo = require('../src/db/repositories/jobs');
    const job = (id, description) => ({ external_id: id, title: 'Clerk', location: 'Austin', url: `https://x.test/${id}`, description });
    const r = await repo.syncForCompany(1, 'paycom', [
      job('new-empty'), job('old-empty'), job('old-text'), job('new-text', '<p>Enter customer records accurately every day.</p>'),
      job('new-stub', '<span>( Job Number: &nbsp; )</span>'),
    ], { company: { ats_slug: 'acme', career_url: null } });
    assert.equal(r.noText, 3);
    const insert = calls.find((c) => /^INSERT INTO jobs/.test(c.s));
    assert.ok(insert.params.includes('old-text') && insert.params.includes('new-text'));
    assert.ok(!['new-empty', 'old-empty', 'new-stub'].some((id) => insert.params.includes(id)));
    const absent = calls.find((c) => /SET absent_syncs = absent_syncs \+ 1/.test(c.s));
    assert.deepEqual(absent.params[1].sort(), ['new-empty', 'new-stub', 'new-text', 'old-empty', 'old-text']);

    // On a platform with a fetcher the stub is stored as no text, so the backfill fetches the posting.
    calls.length = 0;
    await repo.syncForCompany(1, 'oracle', [job('o-stub', '&nbsp; - &nbsp; ( ) Description')], { company: { ats_slug: 'acme', career_url: null } });
    const ins = calls.find((c) => /^INSERT INTO jobs/.test(c.s));
    assert.ok(ins.params.includes('o-stub') && !ins.params.some((p) => typeof p === 'string' && p.includes('Description')));
  } finally {
    delete require.cache[repoFile];
    delete require.cache[require.resolve('../src/db/connection')];
  }
});

test('Postgres: the index trigger and the cleanup', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `job_text_${process.pid}`;
  const q = (s, p) => c.query(s, p);
  try {
    await q(`CREATE SCHEMA ${schema}`); await q(`SET search_path = ${schema}`);
    await q(`CREATE TABLE jobs (id bigint PRIMARY KEY, ats text, description text, removed_at timestamptz,
      removed_reason text, unverified_at timestamptz, index_dirty_at timestamp)`);
    const { load, DIR } = require('../src/db/migrations');
    for (const s of load(DIR).find((m) => m.version === '0027').statements) await q(s);

    await q(`INSERT INTO jobs (id, ats, description) VALUES
      (1, 'oracle', NULL), (2, 'oracle', 'text'), (3, 'workday', 'text'), (4, 'oracle', NULL)`);
    await q('UPDATE jobs SET index_dirty_at = NULL');
    await q(`UPDATE jobs SET description = 'now text' WHERE id = 1`);   // gains text
    await q(`UPDATE jobs SET description = 'edited' WHERE id = 2`);     // text edited
    await q(`UPDATE jobs SET description = 'N/A' WHERE id = 3`);        // found empty
    await q(`UPDATE jobs SET description = NULL WHERE id = 4`);         // no change of state
    const { rows } = await q('SELECT id, index_dirty_at IS NOT NULL AS dirty FROM jobs ORDER BY id');
    assert.deepEqual(rows.map((r) => r.dirty), [true, false, true, false]);

    await q('DELETE FROM jobs');
    const TEXT = '<p>Enter customer records accurately every day.</p>';
    await q(`INSERT INTO jobs (id, ats, description, unverified_at, removed_at) VALUES
      (1, 'paycom', NULL, NULL, NULL),          -- no fetcher: retire
      (2, 'workday', 'N/A', NULL, NULL),        -- found empty: retire
      (3, 'oracle', '', NULL, NULL),            -- stored empty: retire
      (4, 'oracle', NULL, NULL, NULL),          -- waiting for the backfill, shown: hide
      (5, 'oracle', NULL, now(), NULL),         -- waiting, already out of search: leave
      (6, 'paycom', $1, NULL, NULL),            -- has text: leave
      (7, 'paycom', NULL, NULL, now()),         -- already retired: leave
      (8, 'paycom', '<span>( Job Number: &nbsp; )</span>', NULL, NULL),   -- stub, no fetcher: retire as N/A
      (9, 'taleo', '&nbsp; - &nbsp; ( ) Description &nbsp;', NULL, NULL)  -- stub, fetcher: clear for a re-fetch`, [TEXT]);
    await q('UPDATE jobs SET index_dirty_at = NULL');
    const { retireNoText } = require('../src/tasks/retire-no-text');
    const dry = await retireNoText(q, { dry: true });
    assert.deepEqual([dry.retire, dry.clear, dry.hide], [4, 1, 1]);
    assert.equal((await q('SELECT count(*)::int n FROM jobs WHERE removed_at IS NOT NULL')).rows[0].n, 1, 'dry run writes nothing');

    const t = await retireNoText(q, { chunk: 2, sleep: async () => {} });
    assert.deepEqual([t.retired, t.cleared, t.hidden], [4, 1, 1]);
    const after = (await q('SELECT id, description, removed_reason, index_dirty_at IS NOT NULL AS dirty FROM jobs ORDER BY id')).rows;
    assert.deepEqual(after.map((r) => r.removed_reason),
      ['no_description', 'no_description', 'no_description', null, null, null, null, 'no_description', null]);
    assert.equal(after[3].dirty, true, 'queued so the sync deletes it from the index');
    assert.equal(after[4].dirty, false);
    assert.equal(after[5].description, TEXT);
    assert.equal(after[7].description, 'N/A', 'a crawl will not bring it back');
    assert.deepEqual([after[8].description, after[8].dirty], [null, true], 'cleared: re-fetched, out of the index meanwhile');
    assert.deepEqual(await retireNoText(q, { dry: true }).then((x) => [x.retire, x.clear, x.hide]), [0, 0, 2], 're-runnable: the cleared stub now waits for the backfill');
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});

test('Postgres: unretireNoText puts back what the backfill retired on a misread fetch', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `job_unretire_${process.pid}`;
  const q = (s, p) => c.query(s, p);
  try {
    await q(`CREATE SCHEMA ${schema}`); await q(`SET search_path = ${schema}`);
    await q('CREATE TABLE companies (id int PRIMARY KEY, ats_slug text)');
    await q(`CREATE TABLE jobs (id bigint PRIMARY KEY, ats text, company_id int, description text, removed_at timestamptz,
      removed_reason text, index_dirty_at timestamp)`);
    await q(`INSERT INTO companies VALUES (1, 'utsw'), (2, 'hcbt.em2.CX'), (3, 'fa-evuf.ocs.CX')`);
    await q(`INSERT INTO jobs (id, ats, company_id, description, removed_at, removed_reason) VALUES
      (1, 'taleo', 1, 'N/A', '2026-12-11 19:00Z', 'no_description'),   -- misread: put back
      (2, 'oracle', 2, 'N/A', '2026-12-11 15:00Z', 'no_description'),  -- skipped tenant: put back
      (3, 'oracle', 3, 'N/A', '2026-12-11 15:00Z', 'no_description'),  -- another tenant: really empty, stays
      (4, 'taleo', 1, 'N/A', '2026-12-10 10:00Z', 'no_description'),   -- before the window: stays
      (5, 'taleo', 1, 'text', '2026-12-11 19:00Z', 'absent'),           -- left its board: stays
      (6, 'icims', 1, 'N/A', '2026-12-11 19:00Z', 'no_description')    -- not selected: stays`);
    const { unretireNoText } = require('../src/tasks/retire-no-text');
    const opts = { since: '2026-12-11T14:00:00Z', selectors: [{ ats: 'taleo' }, { ats: 'oracle', slugPrefix: 'hcbt.' }], sleep: async () => {} };
    const dry = await unretireNoText(q, { ...opts, dry: true });
    assert.deepEqual([dry.candidates, dry.perSelector], [2, { taleo: 1, 'oracle:hcbt.': 1 }]);
    const t = await unretireNoText(q, { ...opts, chunk: 1 });
    assert.equal(t.restored, 2);
    const rows = (await q('SELECT id, description, removed_at IS NULL AS live, removed_reason FROM jobs ORDER BY id')).rows;
    assert.deepEqual(rows.map((r) => [Number(r.id), r.description, r.live]),
      [[1, null, true], [2, null, true], [3, 'N/A', false], [4, 'N/A', false], [5, 'text', false], [6, 'N/A', false]]);
    assert.equal((await unretireNoText(q, opts)).restored, 0, 're-runnable');
    await assert.rejects(unretireNoText(q, { selectors: [{ ats: 'taleo' }] }), /since and selectors/);
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});
