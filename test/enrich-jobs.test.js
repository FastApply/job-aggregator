'use strict';
// Backfill driver (scripts/enrich-jobs.js): selection rules, batch request files, result ingest.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { selectDescriptions, batchLine, writeBatchFiles, ingestResults, storeEnrichments } = require('../scripts/enrich-jobs');

const LONG = (s) => `${s} ${'Responsibilities include building and running services. '.repeat(8)}`;
const NOW = '2026-12-10T00:00:00Z';
const daysAgo = (d) => new Date(Date.parse(NOW) - d * 86400000).toISOString();
const job = (id, sha, { seen = 0, first = 10, desc = LONG(`Job ${sha}. Salary $100,000 - $120,000 per year.`) } = {}) => ({
  id, description_sha1: sha, title: `Engineer ${id}`, location: 'Remote', company: 'Acme',
  last_seen_at: daysAgo(seen), first_seen_at: daysAgo(first), description: desc,
});
async function* iter(rows) { for (const r of rows) yield r; }

const ROWS = [
  job(1, 'a', { first: 30 }),
  job(2, 'b', { first: 1 }),            // newest
  job(3, 'a', { first: 2 }),            // same text as job 1: one request, newest date wins
  job(4, 'c', { seen: 9 }),             // not seen for 9 days: stale
  job(5, 'd', { desc: 'too short' }),   // under min chars
  job(6, 'e', { first: 5 }),            // already enriched
];

test('selection: recent, long enough, one per text, known skipped, newest first', async () => {
  const { chosen, stats } = await selectDescriptions(iter(ROWS), { known: new Set(['e']) });
  assert.deepEqual(chosen.map((c) => [c.sha1, c.jobId]), [['b', 2], ['a', 1]], 'job 1 represents text a (first in export order) but sorts by its newest copy');
  assert.deepEqual([stats.stale, stats.duplicate, stats.known, stats.chosen], [1, 1, 1, 2]);
  const capped = await selectDescriptions(iter(ROWS), { limit: 1 });
  assert.deepEqual(capped.chosen.map((c) => c.sha1), ['b']);
});

test('batch lines are OpenAI batch format with thinking off and the Alibaba model id', () => {
  const l = JSON.parse(batchLine(ROWS[0], { model: 'qwen-flash' }));
  assert.equal(l.custom_id, 'a');
  assert.equal(l.url, '/v1/chat/completions');
  assert.equal(l.body.model, 'qwen-flash');
  assert.equal(l.body.enable_thinking, false);
  assert.deepEqual(l.body.response_format, { type: 'json_object' });
  assert.match(l.body.messages[1].content, /^Title: Engineer 1\nCompany: Acme\nLocation: Remote/);
  assert.throws(() => batchLine(ROWS[0], { model: 'not-a-model' }), /no price/);
});

test('batch files: split per file, each text once, written by its representative job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-'));
  const { chosen } = await selectDescriptions(iter(ROWS));
  const files = await writeBatchFiles(iter(ROWS), chosen, { outDir: dir, perFile: 1, model: 'qwen-flash' });
  assert.deepEqual(files.map((f) => f.requests), [1, 1, 1]);
  const ids = files.map((f) => JSON.parse(fs.readFileSync(f.file, 'utf8').trim()).custom_id);
  assert.deepEqual(ids, ['b', 'a', 'e'], 'newest first');
  assert.match(fs.readFileSync(files[1].file, 'utf8'), /Engineer 1\\n/, 'text a is sent with job 1, not job 3');
});

const answer = (salary) => JSON.stringify({
  salary, experience_level: 'senior', years_experience_min: 5, visa_sponsorship: null, workplace: 'remote',
  remote_scope: null, remote_countries: [], employment_type: 'full_time', job_function: 'Software Engineering',
  occupation: { title: 'Software developer' }, key_skills: [{ name: 'Python', required: true }],
});
const out = (sha, content, status = 200) => JSON.stringify({ id: 'x', custom_id: sha, response: { status_code: status, body: { model: 'qwen-flash', choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } }, error: null });

test('ingest validates against the text that was sent; errors and strangers are counted, not stored', () => {
  const bySha = new Map([['a', ROWS[0]], ['b', ROWS[1]]]);
  const real = { min: 100000, max: 120000, currency: 'USD', interval: 'yearly', quote: 'Salary $100,000 - $120,000 per year' };
  const invented = { ...real, min: 150000, max: 180000, quote: 'Salary $150,000 - $180,000 per year' };
  const { rows, stats } = ingestResults([out('a', answer(real)), out('b', answer(invented)), out('zz', answer(null)), out('a', 'x', 500), ''], bySha, { model: 'qwen-flash' });
  assert.deepEqual([stats.lines, stats.ok, stats.unknown, stats.httpErrors], [4, 2, 1, 1]);
  assert.equal(rows[0].fields.salary.max, 120000);
  assert.equal(rows[1].fields.salary, null, 'salary not in the posting is dropped');
  assert.deepEqual(rows[1].issues, ['salary:quote-not-in-text']);
});

test('Postgres: enrichments are stored once per text and updated in place', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const { load, DIR } = require('../src/db/migrations');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `enrich_store_${process.pid}`;
  const q = (sql, p) => c.query(sql, p);
  try {
    await q(`CREATE SCHEMA ${schema}`);
    await q(`SET search_path = ${schema}`);
    await q('CREATE TABLE jobs (id int PRIMARY KEY)');
    for (const s of load(DIR).find((m) => m.version === '0022').statements) await q(s);
    const row = (sha, issues) => ({ sha1: sha, model: 'qwen-flash', promptVersion: 'extract-v1', fields: { experience_level: 'senior' }, issues });
    await storeEnrichments(q, [row('a', []), row('b', ['salary:quote-not-in-text', 'skills:none'])], { costOf: () => 0.0001 });
    await storeEnrichments(q, [row('a', ['skills:none'])]);
    const { rows } = await q('SELECT description_sha1, issues, fields->>\'experience_level\' AS exp FROM description_enrichments ORDER BY 1');
    assert.deepEqual(rows.map((r) => [r.description_sha1, r.issues, r.exp]),
      [['a', ['skills:none'], 'senior'], ['b', ['salary:quote-not-in-text', 'skills:none'], 'senior']]);
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});
