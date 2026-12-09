'use strict';
/** Polymer: the offline parts, fixtures saved from api.polymer.co 2026-12-08 (Bladework Games, Axoft). */
process.env.POLYMER_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const polymer = require('../src/adapters/polymer');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const LIST = fixture('polymer-list.json');
const JOB = fixture('polymer-job.json');
const AXOFT = fixture('polymer-list-axoft.json');

test('polymer: the slug is the organisation path, from a bare name or a board or job URL', () => {
  assert.equal(polymer.slugOf('Bladework-Games'), 'bladework-games');
  assert.equal(polymer.slugOf('https://jobs.polymer.co/bladework-games/41946'), 'bladework-games');
  assert.equal(polymer.careerUrl('axoft'), 'https://jobs.polymer.co/axoft');
  assert.throws(() => polymer.slugOf('bad slug!'), /HTTP 404/);
});

test('polymer: a list row plus its detail becomes a job with HTML text', () => {
  const j = polymer.toJob(LIST.items[0], 'bladework-games', JOB);
  assert.equal(j.external_id, 'polymer_41946');
  assert.equal(j.title, 'Lighting Artist - Contract');
  assert.equal(j.url, 'https://jobs.polymer.co/bladework-games/41946');
  assert.equal(j.workplace_type, 'remote');
  assert.equal(j.employment_type, 'Full-time');
  assert.equal(j.department, 'Art');
  assert.equal(j.posted_at, '2026-11-24T23:18:13.305Z');
  assert.match(j.description, /^<p>/);
  // No detail read: the row stands on its own, with no text.
  assert.equal(polymer.toJob(LIST.items[0], 'bladework-games', null).description, null);
});

test('polymer: pay text is read into numbers, currency and interval', () => {
  assert.deepEqual(polymer.parseSalary('110K - 125K USD a year'), { min: 110000, max: 125000, currency: 'USD', interval: 'year' });
  assert.deepEqual(polymer.parseSalary('25 - 30 USD an hour'), { min: 25, max: 30, currency: 'USD', interval: 'hour' });
  assert.deepEqual(polymer.parseSalary('3,500 - 4,200 USD a month'), { min: 3500, max: 4200, currency: 'USD', interval: 'month' });
  assert.deepEqual(polymer.parseSalary(null), { min: null, max: null, currency: null, interval: null });
  const paid = AXOFT.items.find((x) => x.salary_pretty);
  const j = polymer.toJob(paid, 'axoft');
  assert.ok(j.salary_min > 0 && j.salary_max >= j.salary_min);
  assert.equal(j.salary_currency, 'USD');
});

test('polymer: fetchJobs pages until is_last, and an unknown organisation is a permanent 404', async () => {
  const real = global.fetch;
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  try {
    global.fetch = async (url) => {
      const u = String(url);
      if (/\/jobs\/\d+$/.test(u)) return json(JOB);
      if (u.includes('/nope/')) return json({ errors: { general: ['no careers_page found'] } }, 422);
      return json(u.endsWith('page=1') ? { items: AXOFT.items, meta: { total: 1, is_last: false, organization_name: 'Axoft' } } : { items: [], meta: { total: 1, is_last: false } });
    };
    const r = await polymer.fetchJobs('axoft');
    assert.equal(r.jobs.length, AXOFT.items.length);
    assert.equal(r.meta.companyName, 'Axoft');
    assert.equal(r.meta.capped, false);
    await assert.rejects(() => polymer.fetchJobs('nope'), /Polymer HTTP 404 \(not found\)/);
  } finally { global.fetch = real; }
});
