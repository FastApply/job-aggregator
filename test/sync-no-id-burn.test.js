'use strict';
/**
 * A sync must not draw sequence values for rows that already exist (src/db/repositories/jobs.js).
 * INSERT ... ON CONFLICT evaluates the id default before it finds the conflict, so the upsert
 * burned one jobs.id per row per sync: 2,097,533,124 of the 32-bit maximum used by 2026-12-10, at
 * ~20-29M a day. Passing the stored id skips the default. Real Postgres only (TEST_PG_URL).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

test('Postgres: re-syncing stored jobs leaves the id sequence where it was', { skip: !process.env.TEST_PG_URL }, async () => {
  const schema = `sync_idburn_${process.pid}`;
  const { Client } = require('pg');
  const admin = new Client({ connectionString: process.env.TEST_PG_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.TEST_PG_URL);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/db');
  const { query } = require('../src/db/connection');
  try {
    await db.migrate();
    const c = (await query(`INSERT INTO companies (career_url, domain, ats, ats_slug, status, origin)
      VALUES ('https://boards.greenhouse.io/acme', 'boards.greenhouse.io', 'greenhouse', 'acme', 'active', 'crawl') RETURNING id`)).rows[0];
    const job = (n, over = {}) => ({ external_id: `greenhouse_${n}`, title: `Engineer ${n}`, location: 'Remote', url: `https://x/${n}`, description: `<p>Job ${n}</p>`, ...over });
    const seq = async () => Number((await query(`SELECT last_value FROM ${schema}.jobs_id_seq`)).rows[0].last_value);
    const ids = async () => Object.fromEntries((await query('SELECT external_id, id FROM jobs ORDER BY id')).rows.map((r) => [r.external_id, r.id]));

    await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1), job(2), job(3)]);
    const first = await ids();
    const afterFirst = await seq();

    // Ten more syncs of the same postings, with changes: no new ids, same rows, changes land.
    for (let i = 0; i < 10; i++) await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1, { title: `Engineer 1 v${i}` }), job(2), job(3)]);
    assert.equal(await seq(), afterFirst, 'no sequence value drawn for existing rows');
    assert.deepEqual(await ids(), first);
    assert.equal((await query("SELECT title FROM jobs WHERE external_id = 'greenhouse_1'")).rows[0].title, 'Engineer 1 v9');

    // A new posting takes exactly one new id.
    const r = await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1), job(2), job(3), job(4)]);
    assert.equal(r.added, 1);
    assert.equal(await seq(), afterFirst + 1);

    // A removed posting that comes back keeps its id and is live again.
    await query("UPDATE jobs SET removed_at = now() WHERE external_id = 'greenhouse_2'");
    const before = await seq();
    await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1), job(2), job(3), job(4)]);
    assert.equal(await seq(), before, 'revived without a new id');
    const back = (await query("SELECT id, removed_at FROM jobs WHERE external_id = 'greenhouse_2'")).rows[0];
    assert.equal(back.id, first.greenhouse_2);
    assert.equal(back.removed_at, null);

    // The Workable marketplace walk upserts one job at a time: same rule.
    const { upsertJob } = require('../src/tasks/crawl-workable-marketplace');
    const mkt = { id: 'ABC1', title: 'Analyst', url: 'https://apply.workable.com/j/ABC1', created: '2026-12-01', location: { city: 'Lagos', country: 'Nigeria' }, description: '<p>Analyst</p>' };
    await upsertJob(mkt, c.id);
    const afterNew = await seq();
    for (let i = 0; i < 5; i++) await upsertJob({ ...mkt, title: `Analyst ${i}` }, c.id);
    assert.equal(await seq(), afterNew, 'marketplace re-sends draw no ids');
    assert.equal((await query("SELECT title FROM jobs WHERE external_id = 'workable_mkt_ABC1'")).rows[0].title, 'Analyst 4');

    // Demand-crawl adds the employer's board, never the feed's job (2026-12-14): no job id drawn at all.
    const { upsertNormalized } = require('../src/tasks/demand-crawl');
    const posting = { externalId: 'lm-77', company: 'Acme', title: 'Engineer', location: 'Remote', source: 'liftmycv',
      applyUrl: 'https://boards.greenhouse.io/acme/jobs/777', jobUrl: 'https://boards.greenhouse.io/acme/jobs/777', atsHint: 'greenhouse' };
    const beforeDemand = await seq();
    assert.equal(await upsertNormalized(posting), 1, 'first sighting adds the board');
    for (let i = 0; i < 4; i++) assert.equal(await upsertNormalized({ ...posting, location: `Remote ${i}` }), 0);
    assert.equal(await seq(), beforeDemand, 'demand hits draw no job ids');
  } finally {
    await db.closeDb().catch(() => {});
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});
