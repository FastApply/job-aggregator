'use strict';
/**
 * Phase 2.1 board merge (src/tasks/board-merge.js, migrations/0015).
 *
 * The planning rules are pure and always tested. The SQL (the redirecting trigger, the merge
 * statements, an upsert after the merge) runs against a real Postgres only when TEST_PG_URL is set,
 * in a throwaway schema:  TEST_PG_URL=postgres://localhost/postgres node --test test/board-merge.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planGroup, planJobs, normalizeUrl, workdayTenant, mergeableSlug, mergeDuplicateBoards, REASON, boardKey,
} = require('../src/tasks/board-merge');
const { load, DIR } = require('../src/db/migrations');

const row = (o) => ({ status: 'active', canonical_id: null, live: 0, ...o });

test('slugs that are URL segments or locales are never merged', () => {
  for (const s of ['careers', 'Jobs', 'apply', 'hcmUI', 'en-us', 'en_GB', 'us', '']) assert.equal(mergeableSlug(s), false, s);
  for (const s of ['stripe', 'jj', 'hp', 'DistributionStox2', 'eigx.us6.cx']) assert.equal(mergeableSlug(s), true, s);
});

test('workday tenant and URL normalization', () => {
  assert.equal(workdayTenant('https://JJ.wd5.myworkdayjobs.com/en-US/JJ'), 'jj');
  assert.equal(workdayTenant('https://osv_amerisure.wd5.myworkdayjobs.com/x'), 'osv_amerisure');
  assert.equal(workdayTenant('https://boards.greenhouse.io/jj'), null);
  assert.equal(workdayTenant('https://petco.myworkdayjobs.com'), 'petco', 'no pod in the host');
  assert.equal(workdayTenant('https://wd3.myworkdaysite.com/recruiting/BlueScope/Careers'), 'bluescope');
  assert.equal(workdayTenant('https://wd3.myworkdaysite.com/en-US'), null);
  assert.equal(normalizeUrl('https://jj.wd5.myworkdayjobs.com/en-US/JJ/'), normalizeUrl('https://jj.wd1.myworkdayjobs.com/pt-BR/jj'));
  assert.notEqual(normalizeUrl('https://jj.wd5.myworkdayjobs.com/en-US/JJ'), normalizeUrl('https://jj.wd5.myworkdayjobs.com/DisplacedEmployees'));
});

test('workday: the busiest active row is the main board, distinct sites stay crawled, repeats of a site stop', () => {
  const members = [
    row({ id: 1, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.wd1.myworkdayjobs.com', live: 4841 }),
    row({ id: 2, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.wd5.myworkdayjobs.com/pt-BR/JJ', live: 1994 }),
    row({ id: 3, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.wd5.myworkdayjobs.com/en-US/JJ', live: 1806 }),
    row({ id: 4, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.wd5.myworkdayjobs.com/en-US/DisplacedEmployees', live: 1764 }),
    row({ id: 5, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.wd5.myworkdayjobs.com/en-US/displacedemployees', live: 676 }),
    row({ id: 6, ats: 'workday', ats_slug: 'jj', career_url: 'https://other.wd5.myworkdayjobs.com/x', live: 9999 }), // not this tenant
    row({ id: 7, ats: 'workday', ats_slug: 'jj', career_url: 'https://jj.myworkdayjobs.com', live: 10 }), // no pod: same tenant
  ];
  const p = planGroup(members, null);
  assert.equal(p.main, 1);
  assert.deepEqual(p.join.sort(), [2, 3, 4, 5, 7]);
  assert.deepEqual(p.deactivate.sort(), [3, 5, 7],
    'en-US/JJ repeats pt-BR/JJ; displacedemployees repeats DisplacedEmployees; jj.myworkdayjobs.com repeats the main site');
});

test('other platforms: only rows sharing a posting join, and every joined active row stops being crawled', () => {
  const members = [
    row({ id: 10, ats: 'greenhouse', ats_slug: 'gravity', career_url: 'https://boards.greenhouse.io/gravity', live: 40 }),
    row({ id: 11, ats: 'greenhouse', ats_slug: 'gravity', career_url: 'https://job-boards.greenhouse.io/gravity', live: 40 }),
    row({ id: 12, ats: 'greenhouse', ats_slug: 'gravity', career_url: 'https://jobs.ashbyhq.com/gravity', status: 'inactive' }),
  ];
  const p = planGroup(members, new Set([11]));
  assert.deepEqual(p, { main: 10, join: [11], deactivate: [11] });
  assert.deepEqual(planGroup(members, new Set()), { skip: 'no_shared_posting', main: 10 });
  assert.equal(planGroup(members.map((m) => ({ ...m, ats_slug: 'careers' })), new Set([11])).skip, 'generic_slug');
});

test('a hand-checked group (ONLY=) is merged even with a generic slug', () => {
  const members = [
    row({ id: 30, ats: 'icims', ats_slug: 'careers', career_url: 'https://careers.icims.com/jobs/search', live: 16 }),
    row({ id: 31, ats: 'icims', ats_slug: 'careers', career_url: 'https://careers.siriusxm.com/careers', live: 16 }),
  ];
  assert.equal(planGroup(members, new Set([31])).skip, 'generic_slug');
  assert.deepEqual(planGroup(members, new Set([31]), { trusted: true }), { main: 30, join: [31], deactivate: [31] });
});

test('a rerun keeps the main board the others already point at', () => {
  const members = [
    row({ id: 20, ats: 'lever', ats_slug: 'acme', career_url: 'a', live: 0 }),
    row({ id: 21, ats: 'lever', ats_slug: 'acme', career_url: 'b', live: 50, canonical_id: 20, status: 'merged' }),
  ];
  assert.equal(planGroup(members, new Set()).main, 20);
});

test('jobs: copies of a live main row retire, a removed main row is revived, a posting only a copy holds moves', () => {
  const T = (h) => new Date(Date.UTC(2026, 11, 6, h));
  const copies = [
    { id: 101, external_id: 'A', last_seen_at: T(10), has_description: true },
    { id: 102, external_id: 'A', last_seen_at: T(12), has_description: false },
    { id: 103, external_id: 'B', last_seen_at: T(9), has_description: true, unverified_at: T(1) },
    { id: 104, external_id: 'C', last_seen_at: T(8), has_description: false },
    { id: 105, external_id: 'C', last_seen_at: T(11), has_description: true },
  ];
  const mainRows = [
    { id: 1, external_id: 'A', removed_at: null, last_seen_at: T(5), has_description: false },
    { id: 2, external_id: 'B', removed_at: T(0), last_seen_at: T(0), has_description: false },
  ];
  const j = planJobs(copies, mainRows);
  assert.deepEqual(j.retire.sort(), [101, 102, 103, 104]);
  assert.deepEqual(j.move, [105], 'the freshest copy of C');
  assert.deepEqual(j.revive, [{ id: 2, last_seen_at: T(9), unverified_at: T(1), from: 103 }]);
  assert.deepEqual(j.refresh, [{ id: 1, last_seen_at: T(12), from: 101 }]);
});

test('taleo: tas-<board> is the same board; the board\'s own row is the main one, the alias stops being crawled', () => {
  assert.equal(boardKey('taleo', 'TAS-Hyatt'), boardKey('taleo', 'hyatt'));
  assert.notEqual(boardKey('lever', 'tas-x'), boardKey('lever', 'x'), 'only Taleo has the alias host');
  assert.equal(normalizeUrl('https://tas-hyatt.taleo.net'), normalizeUrl('https://hyatt.taleo.net/'));
  // UHG on 2026-12-12: the alias row held more live postings, the board's own row is still the main one.
  const members = [
    row({ id: 1, ats: 'taleo', ats_slug: 'tas-uhg', career_url: 'https://tas-uhg.taleo.net', live: 4718 }),
    row({ id: 2, ats: 'taleo', ats_slug: 'uhg', career_url: 'https://uhg.taleo.net', live: 4016 }),
  ];
  assert.deepEqual(planGroup(members, new Set([1])), { main: 2, join: [1], deactivate: [1] });
});

test('Postgres: merge, trigger redirect and an upsert after the merge', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `board_merge_test_${process.pid}`;
  const q = (sql, p) => c.query(sql, p);
  try {
    await q(`CREATE SCHEMA ${schema}`);
    await q(`SET search_path = ${schema}`);
    await q(`CREATE TABLE companies (id serial PRIMARY KEY, ats text, ats_slug text, career_url text UNIQUE,
              status text DEFAULT 'active', company_name text, updated_at timestamp)`);
    await q(`CREATE TABLE jobs (id serial PRIMARY KEY, external_id text, company_id int, ats text, title text,
              description text, removed_at timestamp, removed_reason text, last_seen_at timestamp DEFAULT now(),
              absent_syncs int DEFAULT 0, unverified_at timestamptz, index_dirty_at timestamp,
              UNIQUE (external_id, company_id))`);
    await q('ALTER TABLE jobs ADD COLUMN posting_key text');
    const migs = load(DIR);
    for (const v of ['0015', '0012']) for (const s of migs.find((m) => m.version === v).statements) await q(s);

    const ins = async (ats, slug, url, status = 'active') => (await q(
      'INSERT INTO companies (ats, ats_slug, career_url, status) VALUES ($1,$2,$3,$4) RETURNING id', [ats, slug, url, status])).rows[0].id;
    const main = await ins('greenhouse', 'acme', 'https://boards.greenhouse.io/acme');
    const dup = await ins('greenhouse', 'ACME', 'https://job-boards.greenhouse.io/acme');
    const wdA = await ins('workday', 'en-us', 'https://bigco.wd5.myworkdayjobs.com/en-US/Ext');   // slug misread
    const wdB = await ins('workday', 'bigco', 'https://bigco.wd1.myworkdayjobs.com/Internal');
    const job = (eid, cid, extra = {}) => q(
      `INSERT INTO jobs (external_id, company_id, ats, title, description, removed_at, last_seen_at)
       VALUES ($1,$2,'x','t',$3,$4,coalesce($5, now()))`,
      [eid, cid, extra.description ?? 'd', extra.removed_at ?? null, extra.last_seen_at ?? null]);
    await job('1', main); await job('1', dup);                       // live on both
    await job('2', main, { removed_at: new Date() }); await job('2', dup); // removed on main, live on copy
    await job('3', dup);                                             // only the copy
    await job('5', main); await job('6', main);                      // 3 live each: the lower id is the main board
    await job('R-1', wdA); await job('R-1', wdB); await job('R-2', wdA);

    // The main board's copy of '1' has no text and an older sighting: the merge refreshes it from the copy.
    await q(`UPDATE jobs SET description = NULL, last_seen_at = now() - interval '3 days' WHERE company_id = $1 AND external_id = '1'`, [main]);
    await q(`UPDATE jobs SET description = 'from copy' WHERE company_id = $1 AND external_id = '1'`, [dup]);

    const dry = await mergeDuplicateBoards(q, { apply: false });
    assert.equal(dry.workdaySlugsRepaired, 1);
    assert.equal((await q("SELECT count(*)::int n FROM jobs WHERE removed_at IS NULL")).rows[0].n, 9, 'a dry run writes nothing');

    const t = await mergeDuplicateBoards(q, { apply: true, sleep: async () => {} });
    assert.equal(t.merged, 2);
    const live = (await q('SELECT external_id, company_id, posting_key FROM jobs WHERE removed_at IS NULL ORDER BY external_id')).rows;
    assert.deepEqual(live.map((r) => [r.external_id, r.company_id]),
      [['1', main], ['2', main], ['3', main], ['5', main], ['6', main], ['R-1', live.find((r) => r.external_id === 'R-1').company_id], ['R-2', live.find((r) => r.external_id === 'R-2').company_id]]);
    assert.equal(new Set(live.filter((r) => r.external_id.startsWith('R-')).map((r) => r.company_id)).size, 1, 'one workday board');
    assert.ok(live.every((r) => r.posting_key), 'every live row keyed');
    assert.equal(new Set(live.map((r) => r.posting_key)).size, live.length, 'no posting twice');
    assert.equal((await q(`SELECT count(*)::int n FROM jobs WHERE removed_reason = $1`, [REASON])).rows[0].n, 3);
    assert.equal((await q('SELECT status FROM companies WHERE id = $1', [dup])).rows[0].status, 'merged');
    const refreshed = (await q(`SELECT description, last_seen_at > now() - interval '1 day' AS fresh FROM jobs
                                 WHERE company_id = $1 AND external_id = '1'`, [main])).rows[0];
    assert.deepEqual(refreshed, { description: 'from copy', fresh: true }, 'refresh copies text and the newer sighting');
    const revived = (await q(`SELECT removed_reason, absent_syncs, description FROM jobs WHERE company_id = $1 AND external_id = '2'`, [main])).rows[0];
    assert.deepEqual(revived, { removed_reason: null, absent_syncs: 0, description: 'd' });
    const wd = (await q('SELECT id, ats_slug, status, canonical_id FROM companies WHERE ats = $1 ORDER BY id', ['workday'])).rows;
    assert.ok(wd.every((r) => r.ats_slug === 'bigco'));
    assert.ok(wd.every((r) => r.status === 'active'), 'two different sites: both stay crawled');

    // A crawl of the merged row after the merge: the upsert lands on the main board's row.
    await q(`INSERT INTO jobs (external_id, company_id, ats, title) VALUES ('1', $1, 'x', 'new title'), ('4', $1, 'x', 'n')
             ON CONFLICT (external_id, company_id) DO UPDATE SET title = EXCLUDED.title, removed_at = NULL`, [dup]);
    const after = (await q('SELECT external_id, company_id, title FROM jobs WHERE removed_at IS NULL AND external_id IN ($1,$2) ORDER BY 1', ['1', '4'])).rows;
    assert.deepEqual(after, [{ external_id: '1', company_id: main, title: 'new title' }, { external_id: '4', company_id: main, title: 'n' }]);

    const again = await mergeDuplicateBoards(q, { apply: true, sleep: async () => {} });
    assert.equal(again.merged, 0, 'a rerun has nothing to do');
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});

test('Postgres: a Taleo alias board (tas-) merges into its board', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `board_merge_tas_${process.pid}`;
  const q = (sql, p) => c.query(sql, p);
  try {
    await q(`CREATE SCHEMA ${schema}`);
    await q(`SET search_path = ${schema}`);
    await q(`CREATE TABLE companies (id serial PRIMARY KEY, ats text, ats_slug text, career_url text UNIQUE,
              status text DEFAULT 'active', company_name text, updated_at timestamp)`);
    await q(`CREATE TABLE jobs (id serial PRIMARY KEY, external_id text, company_id int, ats text, title text,
              description text, removed_at timestamp, removed_reason text, last_seen_at timestamp DEFAULT now(),
              absent_syncs int DEFAULT 0, unverified_at timestamptz, index_dirty_at timestamp,
              UNIQUE (external_id, company_id))`);
    await q('ALTER TABLE jobs ADD COLUMN posting_key text');
    const migs = load(DIR);
    for (const v of ['0015', '0012']) for (const s of migs.find((m) => m.version === v).statements) await q(s);
    const ins = async (slug, url) => (await q(
      "INSERT INTO companies (ats, ats_slug, career_url) VALUES ('taleo', $1, $2) RETURNING id", [slug, url])).rows[0].id;
    const board = await ins('hyatt', 'https://hyatt.taleo.net');
    const alias = await ins('tas-hyatt', 'https://tas-hyatt.taleo.net');
    const other = await ins('tas-other', 'https://tas-other.taleo.net'); // an alias alone: nothing to merge
    for (const [eid, cid] of [['taleo_A', board], ['taleo_A', alias], ['taleo_B', alias], ['taleo_C', other]]) {
      await q("INSERT INTO jobs (external_id, company_id, ats, title, description) VALUES ($1, $2, 'taleo', 't', 'd')", [eid, cid]);
    }
    const t = await mergeDuplicateBoards(q, { apply: true, sleep: async () => {} });
    assert.equal(t.merged, 1);
    const live = (await q('SELECT external_id, company_id, posting_key FROM jobs WHERE removed_at IS NULL ORDER BY 1')).rows;
    assert.deepEqual(live.map((r) => [r.external_id, r.company_id, r.posting_key]),
      [['taleo_A', board, 'taleo:hyatt:taleo_A'], ['taleo_B', board, 'taleo:hyatt:taleo_B'], ['taleo_C', other, 'taleo:tas-other:taleo_C']]);
    const rows = (await q('SELECT id, status, canonical_id FROM companies ORDER BY id')).rows;
    assert.deepEqual(rows.map((r) => [r.status, r.canonical_id]), [['active', null], ['merged', board], ['active', null]],
      'the alias is the same site: no longer crawled');
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});
