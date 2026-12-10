'use strict';
/**
 * A crawl keeps LLM-enriched values while the description it was read from is unchanged
 * (src/db/repositories/jobs.js, the ENRICHED guard). Without it every sync re-ran the regex
 * classifiers and overwrote seniority, visa, workplace, employment type and salary. A changed
 * text voids the enrichment (enriched_at NULL) and the crawl's values apply again.
 * Runs against a real Postgres only when TEST_PG_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

test('Postgres: enriched values survive re-crawls of the same text; a new text voids them',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const schema = `sync_enrich_${process.pid}`;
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
    const { load, DIR } = require('../src/db/migrations');
    const { descriptionSha1 } = require('../src/enrich/description-hash');
    try {
      await db.migrate();
      for (const s of load(DIR).find((m) => m.version === '0022').statements) await query(s);
      const c = (await query(`INSERT INTO companies (career_url, domain, ats, ats_slug, status, origin)
        VALUES ('https://boards.greenhouse.io/acme', 'boards.greenhouse.io', 'greenhouse', 'acme', 'active', 'crawl') RETURNING id`)).rows[0];
      const TEXT = '<p>Shift Lead. Pay $18 - $21 per hour. Full time.</p>';
      const row = (over) => ({
        external_id: 'greenhouse_1', title: 'Shift Lead', location: 'Austin, TX', url: 'https://x/1',
        description: TEXT, experience_level: 'entry', visa_sponsorship: '', workplace_type: null,
        employment_type: null, salary_min: null, salary_max: null, ...over,
      });
      const read = async () => (await query(`SELECT experience_level, workplace_type, employment_type, salary_min,
        description_sha1, enriched_at FROM jobs`)).rows[0];

      await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [row({})]);
      let r = await read();
      assert.equal(r.description_sha1, descriptionSha1(TEXT), 'the crawl records the text hash');
      assert.equal(r.experience_level, 'entry');

      // The apply step writes enriched values (simulated here).
      await query(`UPDATE jobs SET experience_level = 'lead', workplace_type = 'Onsite', employment_type = 'Full-time',
        salary_min = '18', salary_max = '21', salary_currency = 'USD', salary_interval = 'hourly', enriched_at = now()`);

      // Re-crawl, same text, regex says otherwise: enriched values stay.
      await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [row({ experience_level: 'mid', workplace_type: 'remote', salary_min: '99', salary_max: '99', salary_interval: 'hourly' })]);
      r = await read();
      assert.deepEqual([r.experience_level, r.workplace_type, r.employment_type, r.salary_min], ['lead', 'Onsite', 'Full-time', '18']);
      assert.ok(r.enriched_at, 'still enriched');

      // A crawl without text (list-only response) also keeps them.
      await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [row({ description: null, experience_level: 'mid' })]);
      r = await read();
      assert.equal(r.experience_level, 'lead');
      assert.equal(r.description_sha1, descriptionSha1(TEXT));

      // The text changes: enrichment void, crawl values apply.
      const NEW = '<p>Shift Lead. Pay $20 - $23 per hour. Part time.</p>';
      await db.jobsRepo.syncForCompany(c.id, 'greenhouse', [row({ description: NEW, experience_level: 'mid', employment_type: 'Part time' })]);
      r = await read();
      assert.equal(r.enriched_at, null, 'a new text needs re-enrichment');
      assert.equal(r.description_sha1, descriptionSha1(NEW));
      assert.deepEqual([r.experience_level, r.employment_type], ['mid', 'Part-time']);
    } finally {
      await db.closeDb().catch(() => {});
      if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.end();
    }
  });
