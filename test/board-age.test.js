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

test('a missing or unreadable window becomes the 30-day cap; an asked window is kept up to 180 days', () => {
  assert.equal(capPosted(undefined, {}), '30d');
  assert.equal(capPosted('', {}), '30d');
  assert.equal(capPosted('nonsense', {}), '30d');
  assert.equal(capPosted('180d', {}), '180d', "First Apply's FIRST_APPLY_MAX_POSTING_AGE is not cut down");
  assert.equal(capPosted('last_6_months', {}), 'last_6_months');
  assert.equal(capPosted('90d', {}), '90d');
  assert.equal(capPosted('3m', {}), '3m');
  assert.equal(capPosted('365d', {}), '180d', 'wider than 180 days becomes 180 days');
  assert.equal(capPosted('1y', {}), '30d', 'unreadable unit');
  assert.equal(capPosted('365d', { BOARD_REQUEST_MAX_POSTED_DAYS: '90' }), '90d');
  assert.equal(capPosted('90d', { BOARD_REQUEST_MAX_POSTED_DAYS: '1' }), '30d', 'never below the board cap');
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

const { postedTooOld, workdayMinAgeDays, workdayListingTooOld } = require('../src/utils/board-age');

test('postedTooOld: only a readable date past the cap; no date is never too old', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  assert.equal(postedTooOld('2026-11-01', now, {}), true);
  assert.equal(postedTooOld('2026-11-20', now, {}), false);
  assert.equal(postedTooOld(null, now, {}), false);
  assert.equal(postedTooOld('not a date', now, {}), false);
  assert.equal(postedTooOld('2020-01-01', now, { BOARD_MAX_POSTED_DAYS: '0' }), false);
});

test('Workday list labels: least age in days; 30+ means more than 30', () => {
  assert.equal(workdayMinAgeDays('Posted Today'), 0);
  assert.equal(workdayMinAgeDays('Posted Yesterday'), 1);
  assert.equal(workdayMinAgeDays('Posted 1 Day Ago'), 1);
  assert.equal(workdayMinAgeDays('Posted 12 Days Ago'), 12);
  assert.equal(workdayMinAgeDays('Posted 30+ Days Ago'), 31);
  assert.equal(workdayMinAgeDays('Publié il y a plus de 30 jours'), null);
  assert.equal(workdayMinAgeDays(undefined), null);
  assert.equal(workdayListingTooOld('Posted 30+ Days Ago', {}), true);
  assert.equal(workdayListingTooOld('Posted 29 Days Ago', {}), false);
  assert.equal(workdayListingTooOld('Posted 30+ Days Ago', { BOARD_MAX_POSTED_DAYS: '60' }), false, 'a label cannot prove 60 days');
  assert.equal(workdayListingTooOld('Posted 30+ Days Ago', { BOARD_MAX_POSTED_DAYS: '0' }), false);
});

test('a posted date more than a day ahead is not a date; the index filter never returns one', () => {
  const { postedInFuture } = require('../src/utils/board-age');
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(postedInFuture('9999-01-16', now), true);
  assert.equal(postedInFuture('2028-11-30', now), true);
  assert.equal(postedInFuture('2026-12-16T00:00:00Z', now), false, 'within a day: time zones');
  assert.equal(postedInFuture(null, now), false);
  const built = buildFilter({ posted: '30d' });
  const hi = /posted_ts <= (\d+)/.exec(built.filter);
  assert.ok(hi, built.filter);
  assert.ok(Math.abs(Number(hi[1]) - (Math.floor(Date.now() / 1000) + 86400)) < 5);
});

test('docs/FRESHNESS.md and the deploy examples state the limits the code applies', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { requestMaxPostedDays } = require('../src/utils/board-age');
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

  const doc = read('docs/FRESHNESS.md');
  assert.ok(doc.includes(`posted in the last ${maxPostedDays({})} days`));
  assert.ok(doc.includes(`up to ${requestMaxPostedDays({})} days`));

  // The default, read with SYNC_ABSENT_LIMIT unset: jobs.js takes it once, when it loads.
  const jobsPath = require.resolve('../src/db/repositories/jobs');
  const { SYNC_ABSENT_LIMIT } = process.env;
  delete process.env.SYNC_ABSENT_LIMIT;
  delete require.cache[jobsPath];
  assert.equal(require(jobsPath).ABSENT_LIMIT, 3);
  if (SYNC_ABSENT_LIMIT !== undefined) process.env.SYNC_ABSENT_LIMIT = SYNC_ABSENT_LIMIT;
  assert.ok(doc.includes('Missing from 3 successful syncs in a row (`SYNC_ABSENT_LIMIT`)'));
  assert.equal(require('../src/tasks/mark-unverified').config({}).days, 7);
  assert.ok(doc.includes('for 7 days'));

  for (const file of ['deploy/coolify/web.env.example', 'deploy/coolify/worker.env.example']) {
    const set = /^BOARD_MAX_POSTED_DAYS=(\d+)/m.exec(read(file));
    assert.ok(set, `${file} sets BOARD_MAX_POSTED_DAYS`);
    assert.equal(Number(set[1]), maxPostedDays({}), file);
  }
});
