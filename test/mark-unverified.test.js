const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { markUnverified, config, BOARDS_SQL, MARK_SQL, UNMARK_SQL } = require('../src/tasks/mark-unverified');
const { load, DIR } = require('../src/db/migrations');

// A fake production: boards, jobs, an outbox the test controls. Implements just the four statements.
function fake({ boards, jobs, outbox = [0] }) {
  let o = 0; const calls = [];
  const days = (d) => Date.now() - d * 86400000;
  const q = async (sql, params = []) => {
    calls.push(sql === BOARDS_SQL ? 'boards' : sql === MARK_SQL ? 'mark' : sql === UNMARK_SQL ? 'unmark' : 'outbox');
    if (/index_dirty_at IS NOT NULL/.test(sql) && !/UPDATE/.test(sql)) return { rows: [{ n: outbox[Math.min(o++, outbox.length - 1)] }] };
    if (sql === UNMARK_SQL) {
      const [exempt, d] = params; let n = 0;
      for (const j of jobs) if (j.unverified && !j.removed && (exempt.includes(j.ats) || j.seen >= days(d))) { j.unverified = false; j.dirty = true; n++; }
      return { rowCount: n };
    }
    if (sql === BOARDS_SQL) {
      const [exempt, d, always, after] = params;
      return { rows: boards.filter((b) => b.id > after && !exempt.includes(b.ats)
        && (b.okAt == null || b.okAt < days(d) || b.outcome === 'partial' || always.includes(b.ats))).map((b) => ({ id: b.id })) };
    }
    if (sql === MARK_SQL) {
      const [ids, d, exempt, limit] = params; let n = 0;
      for (const j of jobs) if (n < limit && ids.includes(j.board) && !j.removed && !j.unverified && j.seen < days(d) && !exempt.includes(j.ats)) { j.unverified = true; j.dirty = true; n++; }
      return { rowCount: n };
    }
    throw new Error(`unexpected ${sql}`);
  };
  return { q, calls };
}

const D = (n) => Date.now() - n * 86400000;

test('marks only stale live jobs on boards that are not being confirmed; no platform is exempt by default', async () => {
  const boards = [
    { id: 1, ats: 'smartrecruiters', okAt: D(10) },             // crawls failing for 10 days
    { id: 2, ats: 'greenhouse', okAt: D(0) },                   // crawled fine today: absence rule covers it
    { id: 3, ats: 'workday', okAt: null },                      // never crawled OK: stale jobs hidden
    { id: 4, ats: 'teamtailor', okAt: D(0), outcome: 'partial' }, // capped crawl
  ];
  const jobs = [
    { board: 1, ats: 'smartrecruiters', seen: D(9) },
    { board: 1, ats: 'smartrecruiters', seen: D(1) },           // seen recently: stays
    { board: 1, ats: 'smartrecruiters', seen: D(30), removed: true },
    { board: 2, ats: 'greenhouse', seen: D(20) },
    { board: 3, ats: 'workday', seen: D(40) },
    { board: 4, ats: 'teamtailor', seen: D(8) },
  ];
  const f = fake({ boards, jobs });
  const r = await markUnverified(f.q, { env: {}, sleep: async () => {} });
  assert.deepEqual(jobs.map((j) => !!j.unverified), [true, false, false, false, true, true]);
  assert.equal(r.marked, 3);
  assert.ok(jobs.filter((j) => j.unverified).every((j) => j.dirty), 'every marked job is queued for the index');
});

test('platforms excluded from absence removal are always scanned, and an exempt list can be emptied', async () => {
  const boards = [{ id: 1, ats: 'successfactors', okAt: D(0) }, { id: 2, ats: 'workday', okAt: D(0) }];
  const jobs = [{ board: 1, ats: 'successfactors', seen: D(12) }, { board: 2, ats: 'workday', seen: D(12) }];
  const f = fake({ boards, jobs });
  await markUnverified(f.q, { env: { ABSENCE_REMOVAL_SKIP_ATS: 'workday,successfactors', UNVERIFIED_EXEMPT_ATS: '' }, sleep: async () => {} });
  assert.deepEqual(jobs.map((j) => !!j.unverified), [true, true]);
});

test('the un-mark pass releases marks that no longer apply: exempt platform, or seen within the window', async () => {
  const jobs = [
    { board: 1, ats: 'workday', seen: D(20), unverified: true },
    { board: 1, ats: 'lever', seen: D(1), unverified: true },
    { board: 1, ats: 'lever', seen: D(20), unverified: true },
  ];
  const f = fake({ boards: [], jobs });
  const r = await markUnverified(f.q, { env: { UNVERIFIED_EXEMPT_ATS: 'workday' }, sleep: async () => {} });
  assert.equal(r.unmarked, 2);
  assert.deepEqual(jobs.map((j) => !!j.unverified), [false, false, true]);
  assert.ok(jobs[0].dirty && jobs[1].dirty, 'released jobs go back to the index');
});

test('waits while the search outbox is over the limit, and stops cleanly on shutdown', async () => {
  const boards = [{ id: 1, ats: 'lever', okAt: null }, { id: 2, ats: 'lever', okAt: null }];
  const jobs = [{ board: 1, ats: 'lever', seen: D(9) }, { board: 2, ats: 'lever', seen: D(9) }];
  let slept = 0;
  const f = fake({ boards, jobs, outbox: [50000, 100] });
  await markUnverified(f.q, { env: {}, chunk: 1, maxOutbox: 40000, sleep: async () => { slept++; } });
  assert.equal(slept, 1);
  const g = fake({ boards, jobs: jobs.map((j) => ({ ...j, unverified: false })) });
  const r = await markUnverified(g.q, { env: {}, chunk: 1, sleep: async () => {}, shouldStop: () => true });
  assert.equal(r.stopped, true);
  assert.equal(r.marked, 0);
});

test('a board chunk with more stale jobs than one batch is marked in capped statements, checking the outbox between them', async () => {
  const boards = [{ id: 1, ats: 'workable', okAt: null }];
  const jobs = Array.from({ length: 7 }, () => ({ board: 1, ats: 'workable', seen: D(30) }));
  const f = fake({ boards, jobs });
  const r = await markUnverified(f.q, { env: {}, batch: 3, sleep: async () => {} });
  assert.equal(r.marked, 7);
  assert.equal(f.calls.filter((c) => c === 'mark').length, 3, '3 + 3 + 1');
  const marks = f.calls.map((c, i) => (c === 'mark' ? i : -1)).filter((i) => i >= 0);
  assert.ok(marks.every((i) => f.calls[i - 1] === 'outbox'), 'the outbox is checked before every statement');
});

test('config: 7 days and no platform exempt by default; an exempt platform is never always-scanned', () => {
  assert.deepEqual(config({}), { days: 7, exempt: [], always: [] });
  assert.deepEqual(config({ ABSENCE_REMOVAL_SKIP_ATS: 'Workday, taleo' }).always, ['workday', 'taleo']);
  assert.deepEqual(config({ ABSENCE_REMOVAL_SKIP_ATS: 'Workday, taleo', UNVERIFIED_EXEMPT_ATS: 'workday' }).always, ['taleo']);
});

test('the SQL: marks set index_dirty_at themselves and never touch removed or exempt rows', () => {
  assert.match(MARK_SQL, /SET unverified_at = now\(\), index_dirty_at = now\(\)/);
  assert.match(MARK_SQL, /removed_at IS NULL AND unverified_at IS NULL/);
  assert.match(MARK_SQL, /ats <> ALL\(\$3::text\[\]\)/);
  assert.match(MARK_SQL, /LIMIT \$4\)/);
  assert.match(UNMARK_SQL, /SET unverified_at = NULL, index_dirty_at = now\(\)/);
  assert.match(BOARDS_SQL, /last_crawl_outcome = 'partial'/);
  assert.ok(![MARK_SQL, UNMARK_SQL].some((s) => /DELETE|removed_at = /i.test(s)), 'nothing is removed');
});

test('migrations 0013/0014: the column, a trigger that clears the mark when a crawl sees the job, a small partial index', () => {
  const m13 = load(DIR).find((x) => x.version === '0013');
  assert.equal(m13.noTransaction, false);
  const [col, fn, trig] = m13.statements;
  assert.equal(col, 'ALTER TABLE jobs ADD COLUMN IF NOT EXISTS unverified_at timestamptz');
  assert.match(fn, /NEW\.unverified_at := NULL;\s+NEW\.index_dirty_at := NOW\(\);/);
  assert.match(trig, /BEFORE UPDATE OF last_seen_at ON jobs\s+FOR EACH ROW\s+WHEN \(OLD\.unverified_at IS NOT NULL AND NEW\.last_seen_at > OLD\.last_seen_at\)/);
  const m14 = load(DIR).find((x) => x.version === '0014');
  assert.equal(m14.noTransaction, true);
  assert.deepEqual(m14.statements, ['CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_unverified ON jobs (ats) WHERE unverified_at IS NOT NULL AND removed_at IS NULL']);
});

test('search: the sync drops unverified jobs from the index, and the Postgres paths filter them', () => {
  const sync = fs.readFileSync(path.join(__dirname, '../src/tasks/meili-sync.js'), 'utf8');
  assert.match(sync, /j\.unverified_at, j\.company_id/);
  assert.match(sync, /const shown = \(r\) => !r\.removed_at && !r\.unverified_at && r\.has_text;/);
  assert.match(sync, /const dead = rows\.filter\(\(r\) => !shown\(r\) \|\| twins\.has\(r\.id\)\)/);
  assert.match(sync, /j\.removed_at IS NULL AND j\.unverified_at IS NULL AND \$\{hasTextSql\('j'\)\} AND j\.id > \$2/);
  const routes = fs.readFileSync(path.join(__dirname, '../src/api/routes/jobs.js'), 'utf8');
  assert.ok(!/removed_at IS NULL/.test(routes), 'every live-job filter in the routes goes through SEARCHABLE');
});
