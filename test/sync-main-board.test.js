'use strict';
/**
 * Phase 2.1 (migrations/0015): a crawl of a board merged into a main board reads and writes the main
 * board's rows, and a board crawled through several sites does not count absence from one of them.
 * The connection is replaced by a recorder; nothing here reaches a database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

delete process.env.DATABASE_URL;
process.env.SANDBOX_REJECT = 'off';

const state = { owner: null, sources: 1, calls: [] };
async function fakeQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  state.calls.push({ s, params });
  if (/^SELECT coalesce\(c\.canonical_id, c\.id\) AS owner/.test(s)) {
    return { rows: state.owner == null ? [] : [{ owner: state.owner, sources: String(state.sources) }] };
  }
  if (/^SELECT count\(\*\) AS n FROM jobs/.test(s)) return { rows: [{ n: '0' }] };
  return { rows: [], rowCount: 0 };
}
const stubLogger = { info() {}, debug() {}, error() {}, warn() {} };
stubLogger.child = () => stubLogger;
const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('../src/db/connection', {
  query: fakeQuery, transaction: (fn) => fn({ query: fakeQuery }), isPostgres: true,
  getDb() {}, closeDb: async () => {}, exec: async () => {}, queryWithTimeout: fakeQuery,
});
stub('../src/logger', stubLogger);
const jobsRepo = require('../src/db/repositories/jobs');

const jobs = [{ external_id: 'a', title: 'Engineer', location: 'Remote', url: 'https://x/a' },
  { external_id: 'b', seenOnly: true }];
const company = { ats_slug: 'jj', career_url: null };
const find = (re) => state.calls.filter((c) => re.test(c.s));

test('a merged board reads, writes and counts absence under its main board', async () => {
  Object.assign(state, { owner: 7, sources: 1, calls: [] });
  const r = await jobsRepo.syncForCompany(42, 'greenhouse', jobs, { company });
  assert.deepEqual(find(/^SELECT id, external_id, removed_at, CASE WHEN description .* FROM jobs WHERE company_id = \?/)[0].params, [7]);
  assert.equal(find(/^INSERT INTO jobs/)[0].params[1], 7, 'the row is written under the main board');
  assert.equal(find(/^UPDATE jobs SET last_seen_at/)[0].params[0], 7, 'seen-only postings too');
  assert.equal(find(/^UPDATE jobs SET absent_syncs = absent_syncs \+ 1/)[0].params[0], 7);
  assert.equal(r.held, null);
});

test('a board crawled through several sites does not count absence from one crawl', async () => {
  Object.assign(state, { owner: 7, sources: 3, calls: [] });
  const r = await jobsRepo.syncForCompany(42, 'workday', jobs, { company });
  assert.equal(find(/^UPDATE jobs SET absent_syncs/).length, 0);
  assert.equal(r.held, 'multi_source');
});

test('an unmerged board, or a database without the column, behaves as before', async () => {
  Object.assign(state, { owner: null, sources: 1, calls: [] });
  await jobsRepo.syncForCompany(42, 'lever', jobs, { company });
  assert.equal(find(/^INSERT INTO jobs/)[0].params[1], 42);
  assert.equal(find(/^UPDATE jobs SET absent_syncs = absent_syncs \+ 1/)[0].params[0], 42);
});
