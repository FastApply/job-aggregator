'use strict';
// Phase 2.5b: boards whose employer display name differs from the name the index holds get their
// live jobs queued for re-index, paced on the job outbox (src/tasks/reindex-employer-names.js).
// Runs against a real Postgres only when TEST_PG_URL is set.
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, DIR } = require('../src/db/migrations');
const { reindexEmployerNames } = require('../src/tasks/reindex-employer-names');
const { INDEX_COMPANY_SELECT, INDEX_COMPANY_JOIN } = require('../src/utils/meili');

test('Postgres: renamed employers re-index their boards once, paced, and the index query reads the new name',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `reindex_names_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q(`CREATE TABLE companies (id int PRIMARY KEY, employer_id int, company_name text, domain text, ats_slug text,
                logo_url text, canonical_id int, last_crawl_jobs int)`);
      await q('CREATE TABLE jobs (id int PRIMARY KEY, company_id int, removed_at timestamp, index_dirty_at timestamp)');
      for (const v of ['0017', '0019', '0020', '0021']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO employers (id, key, name, display_name) VALUES
        (1, 'board:1', '0005a0af-b8ae-4a24-9ae3-458109fffbda', NULL),   -- no display name: board name stays
        (2, 'board:2', 'Woodmans Inc', 'Woodmans'),                     -- renamed
        (3, 'board:3', 'Stripe', 'Stripe')`);                           // unchanged
      await q(`INSERT INTO companies (id, employer_id, company_name, last_crawl_jobs) VALUES
        (1, 1, '0005a0af-b8ae-4a24-9ae3-458109fffbda', 5), (2, 2, '0005a0af-woodmans', 3), (3, 3, 'Stripe', 9)`);
      await q(`INSERT INTO jobs (id, company_id, removed_at, index_dirty_at) VALUES
        (10, 2, NULL, NULL), (11, 2, NULL, NULL), (12, 2, now(), NULL), (13, 2, NULL, now()), (20, 3, NULL, NULL), (30, 1, NULL, NULL)`);

      const dry = await reindexEmployerNames(q, {});
      assert.equal(dry.behind, 1, 'only the renamed board is behind');
      assert.equal((await q('SELECT count(*)::int n FROM jobs WHERE index_dirty_at IS NOT NULL')).rows[0].n, 1, 'a dry run marks nothing');

      const t = await reindexEmployerNames(q, { apply: true, sleep: async () => {} });
      assert.deepEqual([t.boards, t.jobsMarked], [1, 2], 'two live, clean jobs queued; the removed and the in-flight one left');
      assert.equal((await q('SELECT indexed_name FROM companies WHERE id = 2')).rows[0].indexed_name, 'Woodmans');
      assert.equal((await reindexEmployerNames(q, { apply: true })).behind, 0, 'a second pass finds nothing');

      // What every index writer selects now carries the employer's name.
      const { rows } = await q(`SELECT j.id, ${INDEX_COMPANY_SELECT} FROM jobs j LEFT JOIN companies c ON c.id = j.company_id
                                ${INDEX_COMPANY_JOIN} WHERE j.id IN (10, 30) ORDER BY j.id`);
      assert.deepEqual(rows.map((r) => r.company_name), ['Woodmans', '0005a0af-b8ae-4a24-9ae3-458109fffbda']);

      // Paced: with the outbox full the pass waits before writing.
      await q("UPDATE employers SET display_name = 'Woodmans Food' WHERE id = 2");
      let waits = 0;
      await q('UPDATE jobs SET index_dirty_at = now() WHERE id IN (20, 30)');
      const paced = await reindexEmployerNames(q, { apply: true, maxOutbox: 3,
        sleep: async () => { waits++; await q('UPDATE jobs SET index_dirty_at = NULL'); } });
      assert.equal(waits, 1, 'waited once for the outbox to drain');
      assert.equal(paced.jobsMarked, 3);
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });
