'use strict';
// Greenhouse pay-transparency ranges sit outside the job description, so only the API field can
// supply them. Shapes below are trimmed from real boards (2026-12-10).
const test = require('node:test');
const assert = require('node:assert/strict');
const greenhouse = require('../src/adapters/greenhouse');
const { payRange } = greenhouse;

test('annual zone ranges: the first range, in dollars, yearly', () => {
  assert.deepEqual(payRange([
    { min_cents: 14570000, max_cents: 20030000, currency_type: 'USD', title: 'Zone 1 Pay Range' },
    { min_cents: 12000000, max_cents: 17000000, currency_type: 'USD', title: 'Zone 2 Pay Range' },
  ]), { min: 145700, max: 200300, currency: 'USD', interval: 'yearly' });
});

test('hourly from the title; other currencies kept', () => {
  assert.deepEqual(payRange([{ min_cents: 4000, max_cents: 4000, currency_type: 'USD', title: 'Hourly Rate:' }]),
    { min: 40, max: 40, currency: 'USD', interval: 'hourly' });
  assert.deepEqual(payRange([{ min_cents: 2500000, max_cents: 2500000, currency_type: 'EUR', title: 'France Annual Pay Range' }]),
    { min: 25000, max: 25000, currency: 'EUR', interval: 'yearly' });
  assert.equal(payRange([{ min_cents: 27200000, max_cents: 30600000, currency_type: 'USD', title: 'On Target Earnings' }]).interval, 'yearly');
});

test('no interval in the title: decided by the amount, or skipped', () => {
  assert.equal(payRange([{ min_cents: 9000000, max_cents: 11000000, currency_type: 'USD', title: 'Compensation' }]).interval, 'yearly');
  assert.equal(payRange([{ min_cents: 2200, max_cents: 2600, currency_type: 'USD', title: 'Compensation' }]).interval, 'hourly');
  assert.equal(payRange([{ min_cents: 300000, max_cents: 450000, currency_type: 'USD', title: 'Compensation' }]), null, '$3,000-4,500: monthly or weekly? skip');
});

test('empty, zero and one-sided ranges', () => {
  assert.equal(payRange([]), null);
  assert.equal(payRange(undefined), null);
  assert.equal(payRange([{ min_cents: 0, max_cents: 0, title: 'Salary' }]), null);
  assert.deepEqual(payRange([{ min_cents: 0, max_cents: 15000000, currency_type: 'USD', title: 'Salary' }]),
    { min: 150000, max: 150000, currency: 'USD', interval: 'yearly' });
});

test('fetchJobs asks for pay ranges and maps them; jobs without one stay empty', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ jobs: [
      { id: 1, title: 'Engineer', absolute_url: 'https://x/1', pay_input_ranges: [{ min_cents: 19000000, max_cents: 23500000, currency_type: 'USD', title: 'Annual Salary:' }] },
      { id: 2, title: 'Designer', absolute_url: 'https://x/2', pay_input_ranges: [] },
    ] }));
  });
  const { jobs } = await greenhouse.fetchJobs('anthropic');
  assert.match(urls[0], /[?&]pay_transparency=true\b/);
  assert.match(urls[0], /[?&]content=true\b/);
  assert.deepEqual([jobs[0].salary_min, jobs[0].salary_max, jobs[0].salary_currency, jobs[0].salary_interval], ['190000', '235000', 'USD', 'yearly']);
  assert.deepEqual([jobs[1].salary_min, jobs[1].salary_interval], [null, null]);
});
