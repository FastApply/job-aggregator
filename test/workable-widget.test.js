'use strict';
/** Workable is read from the widget list (one request, full text) since 2026-12-17: the v3 list 429s. */
process.env.WORKABLE_MIN_GAP_MS = '20';
process.env.WORKABLE_MAX_BLOCK_WAIT_MS = '150';
process.env.WORKABLE_BLOCK_WAIT_MS = '80';
const test = require('node:test');
const assert = require('node:assert/strict');
const workable = require('../src/adapters/workable');
test.beforeEach(() => workable._reset());

const job = (shortcode, extra = {}) => ({
  title: `Job ${shortcode}`, shortcode, employment_type: 'Full-time', telecommuting: false, department: 'Sales',
  url: `https://apply.workable.com/j/${shortcode}`, published_on: '2026-12-01', created_at: '2026-11-20',
  country: 'United States', city: 'Watertown', state: 'Massachusetts',
  locations: [{ country: 'United States', countryCode: 'US', city: 'Watertown', region: 'Massachusetts', hidden: false }],
  description: '<p>About the role</p><p>Requirements</p>', ...extra,
});
const ok = (body) => ({ ok: true, status: 200, json: async () => body });

test('workable widget: one request gives every posting, mapped with the stored id and url shape', async () => {
  const urls = [];
  const r = await workable.fetchWidget('flexcompute', async (url) => { urls.push(url); return ok({ name: 'Flexcompute Inc.', jobs: [job('A1'), job('B2')] }); });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/api\/v1\/widget\/accounts\/flexcompute\?details=true$/);
  assert.equal(r.name, 'Flexcompute Inc.');
  const j = workable.widgetJob('flexcompute', r.jobs[0]);
  assert.equal(j.external_id, 'workable_A1');
  assert.equal(j.url, 'https://apply.workable.com/flexcompute/j/A1/');
  assert.equal(j.location, 'Watertown, Massachusetts, United States');
  assert.equal(j.posted_at, '2026-12-01');
  assert.equal(j.employment_type, 'Full-time');
  assert.equal(j.workplace_type, null);
  assert.match(j.description, /Requirements/);
});

test('workable widget: a remote posting, a hidden location, no posted date', () => {
  const j = workable.widgetJob('x', job('C3', { telecommuting: true, published_on: '', locations: [{ city: 'Secret', hidden: true }], city: '', state: '', country: '' }));
  assert.equal(j.workplace_type, 'Remote');
  assert.equal(j.location, 'Remote');
  assert.equal(j.posted_at, '2026-11-20');
});

test('workable widget: a posting already stored with text keeps it (no description sent)', () => {
  const j = workable.widgetJob('x', job('D4'), new Set(['workable_D4']));
  assert.equal(j.description, null);
  assert.match(workable.widgetJob('x', job('E5'), new Set(['workable_D4'])).description, /About the role/);
});

test('workable widget: a block is a retry and holds later requests; a 404 is a dead board', async () => {
  for (const status of [403, 429]) {
    workable._reset();
    await assert.rejects(workable.fetchWidget('acme', async () => ({ ok: false, status, headers: new Headers() })), /rate limited/);
  }
  workable._reset();
  await assert.rejects(workable.fetchWidget('gone', async () => ({ ok: false, status: 404, headers: new Headers() })), /Workable HTTP 404/);
});

test('workable: the crawler hands it the stored postings', () => {
  assert.equal(workable.wantsStoredState, true);
});
