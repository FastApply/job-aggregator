'use strict';
// The hourly lane stores, adds to the vocabulary and writes each chunk before extracting the next
// (src/tasks/enrich-new-jobs.js), so a restart mid-run keeps every finished chunk. The store,
// vocabulary and apply steps are stubbed here (their own tests use Postgres); this file runs in its
// own process, so the stubs reach no other test.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const calls = [];
const stub = (rel, exports) => {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('src/enrich/enrichment-store', { storeEnrichments: async (q, rows) => { calls.push(['store', rows.map((r) => r.sha1)]); } });
stub('src/enrich/build-skills', { buildVocabulary: async (q, o) => {
  calls.push(['vocab', o.shas, o.vectorCache instanceof Map]);
  return { names: o.shas.length, created: 1, samples: { merged: [] }, applied: true };
} });
stub('src/tasks/apply-enrichments', { applyEnrichments: async (q, o) => {
  calls.push(['apply', o.shas]);
  return { texts: o.shas.length, written: o.shas.length * 2, changed: { skills: o.shas.length } };
} });
const { enrichNewJobs } = require('../src/tasks/enrich-new-jobs');

const ANSWER = JSON.stringify({
  salary: null, experience_level: 'senior', years_experience_min: 4, education_min: 'bachelor', credentials: [],
  visa_sponsorship: null, visa_quote: null, workplace: 'remote', remote_scope: null, remote_countries: [],
  employment_type: 'full_time', job_function: 'Software Engineering', occupation: 'Software developer',
  skills_required: ['Python', 'PostgreSQL'], skills_preferred: [],
});
const TEXT = `<p>Senior engineer. ${'Build and run services in Python and PostgreSQL. '.repeat(10)}</p>`;
const JOBS = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, description_sha1: `s${i + 1}`, title: 'Engineer', location: 'Remote', description: TEXT, company: 'Acme' }));

function fakeQ(spentBefore = 0) {
  return async (sql) => {
    if (/sum\(cost_usd\)/.test(sql)) return { rows: [{ usd: spentBefore }] };
    if (/FROM jobs j\s+JOIN companies/.test(sql)) return { rows: JOBS };
    if (/max\(description_sha1\)/.test(sql)) return { rows: [{ hi: null, n: 0 }] };
    throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
  };
}

test('each chunk is stored, added to the vocabulary and written before the next is extracted', async () => {
  calls.length = 0;
  let extracted = 0;
  const llm = { chat: async () => { extracted++; calls.push(['llm']); return { content: ANSWER, usage: { prompt_tokens: 100, completion_tokens: 20 }, costUsd: 0.01 }; } };
  const r = await enrichNewJobs(fakeQ(), { llm, model: 'm', maxTexts: 5, chunk: 2, concurrency: 2, dailyBudgetUsd: 10 });
  assert.equal(extracted, 5);
  assert.deepEqual([r.texts, r.stored, r.chunks], [5, 5, 3]);
  const steps = calls.map((c) => c[0]).join(' ');
  assert.equal(steps, 'llm llm store vocab apply llm llm store vocab apply llm store vocab apply');
  assert.deepEqual(calls.filter((c) => c[0] === 'store').map((c) => c[1].sort()), [['s1', 's2'], ['s3', 's4'], ['s5']]);
  assert.ok(calls.filter((c) => c[0] === 'vocab').every((c) => c[2]), 'one vector cache passed to every chunk');
  assert.deepEqual(r.applied, { texts: 5, written: 10, changed: { skills: 5 } }, 'per-chunk totals add up');
  assert.equal(r.vocabulary.names, 5);
  assert.equal(r.vocabulary.samples, undefined);
});

test('the daily budget stops the run after the chunk it runs out in; that chunk is still stored', async () => {
  calls.length = 0;
  const llm = { chat: async () => ({ content: ANSWER, usage: { prompt_tokens: 100, completion_tokens: 20 }, costUsd: 0.4 }) };
  const r = await enrichNewJobs(fakeQ(0), { llm, model: 'm', maxTexts: 5, chunk: 2, concurrency: 1, dailyBudgetUsd: 1 });
  assert.equal(r.stoppedAtBudget, true);
  assert.deepEqual(calls.filter((c) => c[0] === 'store').map((c) => c[1]), [['s1', 's2'], ['s3']]);
});
