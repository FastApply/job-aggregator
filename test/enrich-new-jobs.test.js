'use strict';
// The daily enrichment lane (src/tasks/enrich-new-jobs.js) and the embedding cache
// (src/llm/embed-cache.js), against real Postgres with a fake LLM (TEST_PG_URL).
const test = require('node:test');
const assert = require('node:assert/strict');

const ANSWER = JSON.stringify({
  salary: null, experience_level: 'senior', years_experience_min: 4, education_min: 'bachelor', credentials: [],
  visa_sponsorship: null, visa_quote: null, workplace: 'remote', remote_scope: null, remote_countries: [],
  employment_type: 'full_time', job_function: 'Software Engineering', occupation: 'Software developer',
  skills_required: ['Python', 'PostgreSQL'], skills_preferred: [],
});

async function withSchema(name, fn) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `${name}_${process.pid}`;
  const q = (s, p) => c.query(s, p);
  try {
    await q(`CREATE SCHEMA ${schema}`);
    await q(`SET search_path = ${schema}`);
    await fn(q);
  } finally {
    await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
}

test('Postgres: new texts are enriched once each, stored, added to the vocabulary and applied; the daily budget holds',
  { skip: !process.env.TEST_PG_URL }, async () => {
    await withSchema('enrich_new', async (q) => {
      const { load, DIR } = require('../src/db/migrations');
      await q('CREATE TABLE companies (id int PRIMARY KEY, employer_id int, company_name text)');
      await q(`CREATE TABLE jobs (id int PRIMARY KEY, company_id int, title text, location text, description text,
        removed_at timestamptz, unverified_at timestamptz, ats_facts_at timestamptz, index_dirty_at timestamptz,
        first_seen_at timestamptz DEFAULT now(), last_seen_at timestamptz DEFAULT now(),
        experience_level text, visa_sponsorship text, workplace_type text, employment_type text,
        salary_min text, salary_max text, salary_currency text, salary_interval text, salary_min_annual bigint, salary_max_annual bigint)`);
      for (const v of ['0017', '0019', '0020', '0022', '0024', '0026']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q("INSERT INTO companies VALUES (1, NULL, 'Acme')");
      const TEXT = `<p>Senior engineer. ${'Build and run services in Python and PostgreSQL. '.repeat(10)}</p>`;
      await q(`INSERT INTO jobs (id, company_id, title, description, description_sha1, experience_level, visa_sponsorship) VALUES
        (1, 1, 'Senior Engineer', $1, 'aaa', '', ''), (2, 1, 'Senior Engineer', $1, 'aaa', '', ''),
        (3, 1, 'Engineer', $1 || 'x', 'bbb', '', ''), (4, 1, 'Short', 'too short', 'ccc', '', '')`, [TEXT]);

      let calls = 0;
      const llm = { chat: async () => { calls++; return { content: ANSWER, usage: { prompt_tokens: 100, completion_tokens: 20 }, costUsd: 0.4 }; } };
      const { enrichNewJobs, spentToday } = require('../src/tasks/enrich-new-jobs');

      // Budget 0.5: the first text costs 0.4 and fits; the second would start at 0.4 < 0.5 and run; a third may not.
      const r = await enrichNewJobs(q, { llm, model: 'qwen4-35b-a3b', dailyBudgetUsd: 0.5, concurrency: 1 });
      assert.equal(r.texts, 2, 'texts aaa and bbb; ccc is too short');
      assert.equal(calls, 2);
      assert.equal(r.stored, 2);
      assert.ok(Math.abs(await spentToday(q) - 0.8) < 1e-9, 'spend is read back from the stored results');
      const jobs = (await q('SELECT id, experience_level, workplace_type, job_function, skill_ids, enriched_at IS NOT NULL AS done FROM jobs ORDER BY id')).rows;
      assert.deepEqual(jobs.map((j) => [j.id, j.experience_level, j.done]), [[1, 'senior', true], [2, 'senior', true], [3, 'senior', true], [4, '', false]]);
      assert.equal(jobs[0].skill_ids.length, 2, 'skills resolved through the vocabulary built this run');

      // Over budget for today: nothing is called.
      await q("UPDATE jobs SET enriched_at = NULL, description_sha1 = 'ddd' WHERE id = 3");
      const again = await enrichNewJobs(q, { llm, model: 'qwen4-35b-a3b', dailyBudgetUsd: 0.5 });
      assert.equal(again.stoppedAtBudget, true);
      assert.equal(calls, 2);

      // Catch-up, free and even over budget: a copy of a known text that arrived after it was
      // enriched gets the stored fields; a deadlock on the write is retried.
      await q(`INSERT INTO jobs (id, company_id, title, description, description_sha1, experience_level, visa_sponsorship)
        VALUES (5, 1, 'Senior Engineer', $1, 'aaa', '', '')`, [TEXT]);
      let deadlocks = 0;
      const flaky = (sql, p) => {
        if (/^UPDATE jobs j SET experience_level/.test(sql.trim()) && deadlocks++ === 0) {
          return Promise.reject(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
        }
        return q(sql, p);
      };
      const late = await enrichNewJobs(flaky, { llm, model: 'qwen4-35b-a3b', dailyBudgetUsd: 0.5 });
      assert.equal(calls, 2, 'no LLM call');
      assert.equal(deadlocks, 2, 'the deadlocked write was retried');
      assert.equal(late.catchUp.written, 1);
      const j5 = (await q('SELECT experience_level, enriched_at IS NOT NULL AS done FROM jobs WHERE id = 5')).rows[0];
      assert.deepEqual([j5.experience_level, j5.done], ['senior', true]);
      const none = await enrichNewJobs(q, { llm, model: 'qwen4-35b-a3b', dailyBudgetUsd: 0.5 });
      assert.equal(none.catchUp, undefined, 'nothing left to catch up');
    });
  });

test('Postgres: the embedding cache sends each text once', { skip: !process.env.TEST_PG_URL }, async () => {
  await withSchema('embed_cache', async (q) => {
    const { load, DIR } = require('../src/db/migrations');
    for (const s of load(DIR).find((m) => m.version === '0026').statements) await q(s);
    const sent = [];
    const llm = { embed: async ({ input }) => { sent.push(...input); return { vectors: input.map((t) => [t.length, 1]) }; } };
    const { cachedEmbed } = require('../src/llm/embed-cache');
    const embed = cachedEmbed(q, llm, { dimensions: 2 });
    assert.deepEqual(await embed(['ab', 'abc', 'ab']), [[2, 1], [3, 1], [2, 1]]);
    assert.deepEqual(sent, ['ab', 'abc'], 'a duplicate in one call is sent once');
    assert.deepEqual(await embed(['abc', 'abcd']), [[3, 1], [4, 1]]);
    assert.deepEqual(sent, ['ab', 'abc', 'abcd'], 'cached texts are not sent again');
  });
});
