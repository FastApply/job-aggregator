'use strict';
// Applying stored LLM enrichments to jobs (src/tasks/apply-enrichments.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { planJobUpdate, applyEnrichments, seedHashes } = require('../src/tasks/apply-enrichments');

const F = {
  experience_level: 'lead', visa_sponsorship: null, workplace: 'onsite', employment_type: 'full_time',
  salary: { min: 18, max: 21, currency: 'USD', interval: 'hourly', quote: 'x' }, years_experience_min: 2,
  education_min: 'high_school', credentials: ['Food handler card', 'Says "hi"'],
  job_function: 'Retail & Hospitality', occupation: { title: 'Shift supervisor' },
  key_skills: [{ name: 'Cash handling', required: true }, { name: 'Inventory Management', required: true }, { name: 'Unknown thing', required: false }],
};
const names = { skills: new Map([['cash handling', 11], ['inventory management', 12]]), occupations: new Map([['shift supervisor', 7]]) };
const EMPTY = { experience_level: '', visa_sponsorship: '', workplace_type: null, employment_type: null, salary_min: null, salary_max: null };

test('policy: LLM seniority wins; empty fields fill; ids resolve through the name tables', () => {
  const p = planJobUpdate({ ...EMPTY, experience_level: 'entry' }, F, names);
  assert.equal(p.experience_level, 'lead');
  assert.equal(p.visa_sponsorship, '', 'no LLM visa: the stored blank stays');
  assert.deepEqual([p.workplace_type, p.employment_type], ['Onsite', 'Full-time']);
  assert.deepEqual([p.salary_min, p.salary_max, p.salary_interval, p.salary_min_annual], ['18', '21', 'hourly', 37440]);
  assert.deepEqual([p.job_function, p.years_experience_min, p.occupation_id], ['Retail & Hospitality', 2, 7]);
  assert.deepEqual(p.skill_ids, [11, 12], 'unresolved names left out');
});

test('policy: structured values are kept', () => {
  const p = planJobUpdate({ ...EMPTY, workplace_type: 'Hybrid', employment_type: 'Part-time', salary_min: '50000', salary_max: '60000',
    salary_currency: 'USD', salary_interval: 'yearly', salary_min_annual: 50000, salary_max_annual: 60000, visa_sponsorship: 'no' }, F, names);
  assert.deepEqual([p.workplace_type, p.employment_type, p.salary_min, p.salary_min_annual, p.visa_sponsorship], ['Hybrid', 'Part-time', '50000', 50000, 'no']);
  const feed = planJobUpdate({ ...EMPTY, ats_facts: true, employment_type: null }, F, names);
  assert.equal(feed.employment_type, null, 'a feed row whose type was read from its ATS is left alone');
});

test('Postgres: applies once per text, paces on the outbox, skips replaced texts; seeds hashes from an export',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const schema = `apply_enrich_${process.pid}`;
    const { Client } = require('pg');
    const admin = new Client({ connectionString: process.env.TEST_PG_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_PG_URL);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const c = new Client({ connectionString: url.toString() });
    await c.connect();
    const q = (s, p) => c.query(s, p);
    try {
      await q(`CREATE TABLE jobs (id int PRIMARY KEY, removed_at timestamptz, ats_facts_at timestamptz, index_dirty_at timestamptz,
        experience_level text, visa_sponsorship text, workplace_type text, employment_type text, salary_min text, salary_max text,
        salary_currency text, salary_interval text, salary_min_annual bigint, salary_max_annual bigint)`);
      const { load, DIR } = require('../src/db/migrations');
      for (const v of ['0022', '0024']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO jobs (id, description_sha1, experience_level, visa_sponsorship) VALUES
        (1, 'aaa', 'entry', ''), (2, 'aaa', 'mid', ''), (3, 'bbb', '', ''), (4, NULL, '', ''), (5, 'aaa', '', '')`);
      await q("UPDATE jobs SET removed_at = now() WHERE id = 5");
      await q(`INSERT INTO description_enrichments (description_sha1, model, prompt_version, fields) VALUES
        ('aaa', 'm', 'extract-v2', $1), ('ccc', 'm', 'extract-v2', $1)`, [JSON.stringify(F)]);

      const dry = await applyEnrichments(q, { names });
      assert.deepEqual([dry.texts, dry.jobs, dry.written], [2, 2, 0], 'jobs 1 and 2 share text aaa; 5 is removed; bbb has no enrichment');
      assert.equal((await q("SELECT count(*)::int n FROM jobs WHERE enriched_at IS NOT NULL")).rows[0].n, 0);

      // Outbox full on the first check: one wait, then the write.
      await q('UPDATE jobs SET index_dirty_at = now() WHERE id = 3');
      let waits = 0;
      const t = await applyEnrichments(q, { apply: true, names, maxOutbox: 1, sleep: async () => { waits++; await q('UPDATE jobs SET index_dirty_at = NULL'); } });
      assert.equal(waits, 1);
      assert.equal(t.written, 2);
      const r = (await q('SELECT id, experience_level, workplace_type, salary_min, job_function, skill_ids, occupation_id FROM jobs WHERE id IN (1, 2) ORDER BY id')).rows;
      assert.deepEqual(r.map((x) => [x.id, x.experience_level, x.workplace_type, x.salary_min, x.skill_ids, x.occupation_id]),
        [[1, 'lead', 'Onsite', '18', [11, 12], 7], [2, 'lead', 'Onsite', '18', [11, 12], 7]]);
      const extra = (await q('SELECT education_min, credentials, index_dirty_at IS NOT NULL AS queued FROM jobs WHERE id = 1')).rows[0];
      assert.deepEqual([extra.education_min, extra.credentials, extra.queued], ['high_school', ['Food handler card', 'Says "hi"'], true],
        'education and credentials written; the job is queued for re-index');
      assert.equal((await applyEnrichments(q, { apply: true, names })).jobs, 0, 'a second run finds nothing to do');

      // A newer enrichment for the text is applied again; a job whose text changed meanwhile is not.
      await q("UPDATE description_enrichments SET fields = jsonb_set(fields, '{experience_level}', '\"senior\"'), enriched_at = now() + interval '1 minute' WHERE description_sha1 = 'aaa'");
      await q("UPDATE jobs SET description_sha1 = 'zzz' WHERE id = 2");
      await applyEnrichments(q, { apply: true, names });
      assert.deepEqual((await q('SELECT id, experience_level FROM jobs WHERE id IN (1, 2) ORDER BY id')).rows.map((x) => x.experience_level), ['senior', 'lead']);

      // Seeding: job 4 has no hash; the export says its text is ccc (enriched), job 3 says bbb (not enriched).
      async function* exp() { yield { id: 4, description_sha1: 'ccc' }; yield { id: 3, description_sha1: 'bbb' }; yield { id: 1, description_sha1: 'aaa' }; }
      const s = await seedHashes(q, exp(), { known: new Set(['aaa', 'ccc']), apply: true });
      assert.deepEqual([s.rows, s.candidates, s.written], [3, 2, 1], 'job 1 already has a hash: unchanged');
      assert.equal((await q('SELECT description_sha1 FROM jobs WHERE id = 4')).rows[0].description_sha1, 'ccc');
    } finally {
      await c.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.end();
    }
  });
