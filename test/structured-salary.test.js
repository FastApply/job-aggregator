'use strict';
// Pay published as data: SmartRecruiters `compensation`, Workable salary_* (src/utils/structured-salary.js).
// Shapes trimmed from live responses (2026-12-10).
const test = require('node:test');
const assert = require('node:assert/strict');
const { salaryColumns, smartRecruitersSalary, workableSalary } = require('../src/utils/structured-salary');

test('SmartRecruiters compensation, every period, one-sided ranges', () => {
  assert.deepEqual(smartRecruitersSalary({ min: 22.47, max: 32.55, currency: 'CAD', period: 'HOURLY' }),
    { salary_min: '22.47', salary_max: '32.55', salary_currency: 'CAD', salary_interval: 'hourly', salary_min_annual: 46738, salary_max_annual: 67704 });
  const monthly = smartRecruitersSalary({ max: 2200, currency: 'EUR', period: 'MONTHLY' });
  assert.deepEqual([monthly.salary_min, monthly.salary_max, monthly.salary_interval, monthly.salary_max_annual], ['2200', '2200', 'monthly', 26400]);
  assert.equal(smartRecruitersSalary({ min: 88000, currency: 'EUR', period: 'YEARLY' }).salary_min_annual, 88000);
  assert.equal(smartRecruitersSalary(null), null);
  assert.equal(smartRecruitersSalary({ currency: 'USD', period: 'YEARLY' }), null, 'no amount, no salary');
});

test('Workable salary fields', () => {
  assert.deepEqual(workableSalary({ salary_from: 43000, salary_to: 55000, salary_currency_iso_code: 'CAD', salary_frequency: 'year' }),
    { salary_min: '43000', salary_max: '55000', salary_currency: 'CAD', salary_interval: 'yearly', salary_min_annual: 43000, salary_max_annual: 55000 });
  assert.equal(workableSalary({ description: 'x' }), null);
  assert.equal(salaryColumns({ min: 0, max: -5 }), null, 'zero and negative amounts are not pay');
});

test('SmartRecruiters crawl: structured compensation beats the text regex', async (t) => {
  const sr = require('../src/adapters/smartrecruiters');
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('/postings?')) {
      return new Response(JSON.stringify({ content: u.includes('offset=0') ? [{ id: 'p1', name: 'Clerk', location: {} }, { id: 'p2', name: 'Dev', location: {} }] : [] }));
    }
    if (u.endsWith('/p1')) return new Response(JSON.stringify({ jobAd: { sections: { a: { text: 'Pay $50,000 - $60,000.' } } }, compensation: { min: 14.8, max: 16, currency: 'GBP', period: 'HOURLY' } }));
    return new Response(JSON.stringify({ jobAd: { sections: { a: { text: 'Pay $50,000 - $60,000.' } } } }));
  });
  const { jobs } = await sr.fetchJobs('acme');
  const p1 = jobs.find((j) => j.external_id === 'smartrecruiters_p1');
  const p2 = jobs.find((j) => j.external_id === 'smartrecruiters_p2');
  assert.deepEqual([p1.salary_min, p1.salary_max, p1.salary_currency, p1.salary_interval], ['14.8', '16', 'GBP', 'hourly']);
  assert.deepEqual([p2.salary_min, p2.salary_max, p2.salary_currency], ['50000', '60000', 'USD'], 'no compensation: the text range as before');
});

test('Postgres: stored only on a job without a salary', { skip: !process.env.TEST_PG_URL }, async () => {
  const { Client } = require('pg');
  const { storeSalaryIfMissing } = require('../src/utils/structured-salary');
  const c = new Client({ connectionString: process.env.TEST_PG_URL });
  await c.connect();
  const schema = `structured_salary_${process.pid}`;
  // node-pg speaks $n; the repo helper speaks ?. Translate for this direct client.
  const q = (sql, p) => { let i = 0; return c.query(sql.replace(/\?/g, () => `$${++i}`), p); };
  try {
    await c.query(`CREATE SCHEMA ${schema}; SET search_path = ${schema}`);
    await c.query(`CREATE TABLE jobs (id int PRIMARY KEY, salary_min text, salary_max text, salary_currency text, salary_interval text,
      salary_min_annual bigint, salary_max_annual bigint)`);
    await c.query("INSERT INTO jobs (id) VALUES (1); INSERT INTO jobs (id, salary_min, salary_max) VALUES (2, '90000', '100000')");
    const cols = workableSalary({ salary_from: 43000, salary_to: 55000, salary_currency_iso_code: 'CAD', salary_frequency: 'year' });
    assert.equal(await storeSalaryIfMissing(1, cols, q), 1);
    assert.equal(await storeSalaryIfMissing(2, cols, q), 0, 'an existing salary stays');
    const { rows } = await c.query('SELECT id, salary_min, salary_min_annual, salary_interval FROM jobs ORDER BY id');
    assert.deepEqual(rows.map((r) => [r.id, r.salary_min, r.salary_min_annual == null ? null : Number(r.salary_min_annual), r.salary_interval]),
      [[1, '43000', 43000, 'yearly'], [2, '90000', null, null]]);
  } finally {
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});
