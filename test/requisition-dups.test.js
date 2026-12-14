'use strict';
/**
 * One Workday posting held by several live rows on one board (src/tasks/requisition-dups.js).
 * The planner is pure; the SQL runs against a real Postgres only when TEST_PG_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { planPosting, retireRequisitionDups } = require('../src/tasks/requisition-dups');

const T = (d) => new Date(Date.UTC(2026, 11, d));

test('the crawler row stays over feed rows, even when a feed row is fresher', () => {
  const p = planPosting([
    { id: 1252321748, crawler: false, seen: T(7), text: true },   // sprout_75016327
    { id: 977688627, crawler: true, seen: T(1), text: true },     // workday_R-107221
  ]);
  assert.deepEqual(p, { keep: 977688627, retire: [1252321748], textFrom: null });
});

test('of two crawler rows the one seen last stays; of feeds only, the freshest', () => {
  assert.equal(planPosting([{ id: 1, crawler: true, seen: T(1) }, { id: 2, crawler: true, seen: T(5) }]).keep, 2);
  assert.equal(planPosting([{ id: 7, crawler: false, seen: T(3) }, { id: 8, crawler: false, seen: T(6) }]).keep, 8);
  assert.equal(planPosting([{ id: 9, crawler: false, seen: T(3) }, { id: 4, crawler: false, seen: T(3) }]).keep, 4, 'tie: lower id');
});

test('a kept row without text takes it from a retired row that has it', () => {
  const p = planPosting([{ id: 1, crawler: true, seen: T(5), text: false }, { id: 2, crawler: false, seen: T(4), text: true }]);
  assert.deepEqual(p, { keep: 1, retire: [2], textFrom: 2 });
});

test('Postgres: groups by board and requisition, retires the extras, keeps other boards apart',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `req_dups_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q('CREATE TABLE companies (id int PRIMARY KEY, ats text)');
      await q(`CREATE TABLE jobs (id bigserial PRIMARY KEY, company_id int, external_id text, url text, description text, description_sha1 text,
                last_seen_at timestamp, removed_at timestamp, removed_reason text, index_dirty_at timestamp)`);
      await q("INSERT INTO companies VALUES (1, 'workday'), (2, 'workday'), (3, 'greenhouse')");
      const jj = 'https://jj.wd5.myworkdayjobs.com';
      const rows = [
        [1, 'workday_R-107221', `${jj}/JJ/job/Irvine/Rep_R-107221-1`, 'd', T(1)],
        [1, 'sprout_75016327', `${jj}/en-US/JJ/job/Rep_R-107221-1?src=x`, 'd', T(7)],
        [1, 'aiapply_1', `${jj}/en-US/JJ/job/Scotland/Spec_R-111291`, null, T(6)],
        [1, 'liftmycv_1', `${jj}/JJ/job/Spec_R-111291`, 'text', T(5)],
        [1, 'workday_R-1', `${jj}/JJ/job/Solo_R-1`, 'd', T(5)],                 // alone: untouched
        [2, 'sprout_9', `${jj}/en-US/JJ/job/Rep_R-107221-1`, 'd', T(7)],        // another board
        [3, 'greenhouse_5', 'https://boards.greenhouse.io/x/jobs/5_R-111291', 'd', T(7)],
      ];
      for (const [cid, eid, url, d, seen] of rows) {
        await q('INSERT INTO jobs (company_id, external_id, url, description, last_seen_at) VALUES ($1,$2,$3,$4,$5)', [cid, eid, url, d, seen]);
      }
      await q("UPDATE jobs SET description_sha1 = 'sha-of-text' WHERE external_id = 'liftmycv_1'");
      const dry = await retireRequisitionDups(q, { apply: false });
      assert.equal(dry.postings, 2);
      assert.equal(dry.retire, 2);
      assert.equal((await q('SELECT count(*)::int n FROM jobs WHERE removed_at IS NOT NULL')).rows[0].n, 0, 'dry run writes nothing');

      const t = await retireRequisitionDups(q, { apply: true, sleep: async () => {} });
      assert.equal(t.retired, 2);
      const live = (await q('SELECT external_id, description FROM jobs WHERE removed_at IS NULL ORDER BY external_id')).rows;
      assert.deepEqual(live.map((r) => r.external_id),
        ['aiapply_1', 'greenhouse_5', 'sprout_9', 'workday_R-1', 'workday_R-107221'], 'feeds only: the fresher row stays');
      assert.equal(live.find((r) => r.external_id === 'aiapply_1').description, 'text', 'and takes the text it lacked');
      assert.equal((await q("SELECT description_sha1 FROM jobs WHERE external_id = 'aiapply_1'")).rows[0].description_sha1,
        'sha-of-text', 'with its hash, so it is enriched');
      const reasons = (await q('SELECT external_id, removed_reason FROM jobs WHERE removed_at IS NOT NULL ORDER BY 1')).rows;
      assert.match(reasons[0].removed_reason, /^same posting as #\d+$/);
      assert.equal((await retireRequisitionDups(q, { apply: false })).postings, 0, 'a rerun finds nothing');
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });
