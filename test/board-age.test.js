const test = require('node:test');
const assert = require('node:assert');
const { maxPostedDays, capPosted, postedWithinSql, postedWithinFilter } = require('../src/utils/board-age');
const { buildFilter } = require('../src/db/repositories/jobs-search');
const { toDocument } = require('../src/utils/meili');

test('the board shows 30 days by default; 0 turns the cap off', () => {
  assert.equal(maxPostedDays({}), 30);
  assert.equal(maxPostedDays({ BOARD_MAX_POSTED_DAYS: '14' }), 14);
  assert.equal(maxPostedDays({ BOARD_MAX_POSTED_DAYS: '0' }), 0);
});

test('a missing, wider or unreadable window becomes the cap; a narrower one is kept', () => {
  assert.equal(capPosted(undefined, {}), '30d');
  assert.equal(capPosted('90d', {}), '30d');
  assert.equal(capPosted('3m', {}), '30d');
  assert.equal(capPosted('nonsense', {}), '30d');
  assert.equal(capPosted('24h', {}), '24h');
  assert.equal(capPosted('last_week', {}), 'last_week');
  assert.equal(capPosted('last_month', {}), 'last_month', 'a month is 30 days');
  assert.equal(capPosted(undefined, { BOARD_MAX_POSTED_DAYS: '0' }), undefined);
  assert.equal(capPosted('90d', { BOARD_MAX_POSTED_DAYS: '0' }), '90d');
});

test('the capped window reaches the index filter as posted_ts', () => {
  const built = buildFilter({ posted: capPosted(undefined, {}) });
  const m = /posted_ts >= (\d+)/.exec(built.filter);
  assert.ok(m, built.filter);
  const age = Math.floor(Date.now() / 1000) - Number(m[1]);
  assert.ok(Math.abs(age - 30 * 86400) < 5);
});

test('SQL and index clauses use posted_at, else first_seen_at', () => {
  assert.equal(postedWithinSql('j', true, {}), "COALESCE(j.posted_at, j.first_seen_at) >= NOW() - INTERVAL '30 days'");
  assert.match(postedWithinSql('jobs', false, {}), /jobs\.posted_at >= datetime\('now', '-30 days'\) OR \(jobs\.posted_at IS NULL AND jobs\.first_seen_at/);
  assert.equal(postedWithinSql('j', true, { BOARD_MAX_POSTED_DAYS: '0' }), null);
  assert.equal(postedWithinFilter(1000000, {}), `posted_ts >= ${1000000 - 30 * 86400}`);
  assert.equal(postedWithinFilter(1000000, { BOARD_MAX_POSTED_DAYS: '0' }), null);
});

test('posted_ts: the posted date, else first seen; a future date counts as unknown', () => {
  const seen = '2026-12-01T00:00:00Z';
  const ts = (v) => Math.floor(new Date(v).getTime() / 1000);
  assert.equal(toDocument({ id: 1, posted_at: '2025-06-01T00:00:00Z', first_seen_at: seen }).posted_ts, ts('2025-06-01T00:00:00Z'));
  assert.equal(toDocument({ id: 2, posted_at: null, first_seen_at: seen }).posted_ts, ts(seen));
  const future = new Date(Date.now() + 10 * 86400000).toISOString();
  assert.equal(toDocument({ id: 3, posted_at: future, first_seen_at: seen }).posted_ts, ts(seen));
});
