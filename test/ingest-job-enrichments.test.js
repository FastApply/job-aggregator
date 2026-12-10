'use strict';
// Per-job enrichment files from outside the pipeline (scripts/ingest-job-enrichments.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { ingestBatch } = require('../scripts/ingest-job-enrichments');
const { descriptionSha1 } = require('../src/enrich/description-hash');

const rec = (id, over = {}) => ({ id, salary: null, experience_level: 'entry', years_experience_min: 1, education_min: 'bachelor', credentials: [],
  visa_sponsorship: null, visa_quote: null, workplace: 'onsite', remote_scope: null, remote_countries: [], employment_type: null,
  job_function: 'Other', occupation: 'Clerk', skills_required: ['Data entry', 'Communication', 'Attention to detail'], skills_preferred: [], ...over });

test('Postgres: validated, keyed by text, soft traits dropped, hashes seeded; dry run stores nothing', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `ingest_enrich_${process.pid}`;
  const q = (s, p) => c.query(s, p);
  try {
    await q(`CREATE SCHEMA ${schema}`); await q(`SET search_path = ${schema}`);
    await q('CREATE TABLE jobs (id bigint PRIMARY KEY, title text, location text, description text, removed_at timestamptz)');
    const { load, DIR } = require('../src/db/migrations');
    for (const s of load(DIR).find((m) => m.version === '0022').statements) await q(s);
    const T = '<p>Data entry clerk. Pay is $15.00 per hour. Enter records accurately.</p>';
    await q(`INSERT INTO jobs (id, title, description, description_sha1, removed_at) VALUES
      (1, 'Clerk', $1, NULL, NULL), (2, 'Clerk', $1, $2, NULL), (3, 'Clerk', 'other text', NULL, now()), (4, 'Clerk', NULL, NULL, NULL)`, [T, descriptionSha1(T)]);
    const recs = [
      rec(1, { salary: { min: 15, max: 15, currency: 'USD', interval: 'hourly', quote: 'Pay is $15.00 per hour' } }),
      rec(2), rec(3), rec(4), rec(99),
    ];
    const dry = { records: 0, noJob: 0, removed: 0, noText: 0, sharedText: 0, unparsed: 0, texts: 0, hashesSeeded: 0, issues: {} };
    assert.deepEqual(await ingestBatch(q, recs, { model: 'external', apply: false, seen: new Set(), totals: dry }), []);
    assert.deepEqual([dry.records, dry.noJob, dry.removed, dry.noText, dry.sharedText, dry.texts], [5, 1, 1, 1, 1, 1]);
    assert.equal((await q('SELECT count(*)::int n FROM description_enrichments')).rows[0].n, 0, 'dry run stores nothing');

    const t = { ...dry, records: 0, noJob: 0, removed: 0, noText: 0, sharedText: 0, texts: 0, issues: {} };
    const shas = await ingestBatch(q, recs, { model: 'external', apply: true, seen: new Set(), totals: t });
    assert.deepEqual(shas, [descriptionSha1(T)]);
    const { rows: [e] } = await q('SELECT model, fields FROM description_enrichments');
    assert.equal(e.model, 'external');
    assert.equal(e.fields.salary.max, 15, 'the quoted salary is in the posting');
    assert.deepEqual(e.fields.key_skills.map((k) => k.name), ['Data entry'], 'soft traits dropped');
    assert.equal((await q('SELECT description_sha1 FROM jobs WHERE id = 1')).rows[0].description_sha1, descriptionSha1(T), 'hash seeded');
    assert.equal(t.hashesSeeded, 1);

    // An invented salary is dropped, the rest of the record kept.
    const t2 = { ...t, issues: {} };
    await ingestBatch(q, [rec(1, { salary: { min: 90, max: 90, currency: 'USD', interval: 'hourly', quote: 'Pay is $90 per hour' } })],
      { model: 'external', apply: false, seen: new Set(), totals: t2 });
    assert.equal(t2.issues['salary:quote-not-in-text'], 1);
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});

test('the shared parser drops soft traits from skills for every source', () => {
  const { parseExtraction } = require('../src/enrich/llm-extract');
  const r = parseExtraction(JSON.stringify({ skills_required: ['Communication', 'Excellent written communication', 'Customer service', 'Problem-solving', 'Team leadership', 'Microsoft Excel'], skills_preferred: ['Time management'] }), '');
  assert.deepEqual(r.fields.key_skills.map((k) => k.name), ['Customer service', 'Team leadership', 'Microsoft Excel']);
});
