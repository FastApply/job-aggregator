'use strict';
/**
 * Crawls keep fresh jobs (src/utils/board-age.js, owner 2026-12-15): a posting met for the first
 * time when its own date is past the board's 30 days is not stored; one already stored is still
 * updated, so its last_seen_at stays true. Real Postgres only (TEST_PG_URL).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

test('Postgres: a new posting past 30 days is not stored; a stored one is still updated', { skip: !process.env.TEST_PG_URL }, async () => {
  const schema = `sync_fresh_${process.pid}`;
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
    const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const job = (n, posted) => ({ external_id: `greenhouse_${n}`, title: `Engineer ${n}`, location: 'Remote', url: `https://x/${n}`,
      description: `<p>Job ${n} building data pipelines for a living</p>`, posted_at: posted });

    // Stored while fresh (or before this rule): job 1 is old now but already a row.
    await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1, daysAgo(5))]);
    await query("UPDATE jobs SET posted_at = now() - interval '90 days', last_seen_at = now() - interval '2 days' WHERE external_id = 'greenhouse_1'");

    const r = await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [job(1, daysAgo(90)), job(2, daysAgo(45)), job(3, daysAgo(3)), job(4, null)]);
    assert.equal(r.tooOld, 1);
    const rows = (await query('SELECT external_id, last_seen_at > now() - interval \'1 minute\' AS fresh_seen FROM jobs ORDER BY external_id')).rows;
    assert.deepEqual(rows.map((x) => x.external_id), ['greenhouse_1', 'greenhouse_3', 'greenhouse_4'], 'the new 45-day posting is not stored; no date is kept');
    assert.equal(rows[0].fresh_seen, true, 'the stored old posting is still marked seen');
  } finally {
    process.env.DATABASE_URL = savedUrl;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
