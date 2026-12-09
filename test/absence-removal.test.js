'use strict';
/**
 * Removal rule A (src/db/repositories/jobs.js, syncForCompany): a job missing from ABSENT_LIMIT (3)
 * successful syncs in a row is retired, armed by SYNC_ABSENCE_REMOVAL=1, with two guards added on
 * 2026-12-04:
 *   - platforms in ABSENCE_REMOVAL_SKIP_ATS (default workday) keep counting but never remove: a
 *     verification sample found 3 of 3 reachable "missing" Workday postings live.
 *   - a sync that would retire more than half of a board with more than 20 live jobs removes
 *     nothing (an adapter fault, not an employer closing everything).
 *
 * The absence step is Postgres-only, so the connection is replaced by an in-memory model of the
 * jobs rows that interprets the absence statements; nothing here reaches a database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

delete process.env.DATABASE_URL;
delete process.env.SYNC_ABSENT_LIMIT;
process.env.SANDBOX_REJECT = 'off'; // the sandbox guard is tested elsewhere

const db = { jobs: [], calls: [] };
const live = () => db.jobs.filter((j) => !j.removed_at);
async function fakeQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  db.calls.push(s);
  if (/^UPDATE jobs SET absent_syncs = absent_syncs \+ 1 WHERE company_id = \? AND removed_at IS NULL AND external_id <> ALL/.test(s)) {
    const ids = new Set(params[1]);
    const hit = live().filter((j) => !ids.has(j.external_id));
    for (const j of hit) j.absent_syncs += 1;
    return { rows: [], rowCount: hit.length };
  }
  if (/^SELECT count\(\*\) AS n FROM jobs WHERE company_id = \? AND removed_at IS NULL AND absent_syncs >= \?$/.test(s)) {
    return { rows: [{ n: String(live().filter((j) => j.absent_syncs >= params[1]).length) }] };
  }
  if (/^SELECT count\(\*\) AS n FROM jobs WHERE company_id = \? AND removed_at IS NULL$/.test(s)) {
    return { rows: [{ n: String(live().length) }] };
  }
  if (/^UPDATE jobs SET removed_at = datetime\('now'\), removed_reason = \? WHERE company_id = \? AND removed_at IS NULL AND absent_syncs >= \? RETURNING id$/.test(s)) {
    const hit = live().filter((j) => j.absent_syncs >= params[2]);
    for (const j of hit) { j.removed_at = 'now'; j.removed_reason = params[0]; }
    return { rows: hit.map((j) => ({ id: j.id })), rowCount: hit.length };
  }
  if (/^UPDATE jobs SET removed_at/.test(s)) throw new Error(`unexpected removal statement: ${s}`);
  // The upsert transaction: existing-row lookup, INSERT ... ON CONFLICT, seen-only UPDATE.
  return { rows: [], rowCount: 0 };
}

const warnings = [];
const stubLogger = { info() {}, debug() {}, error() {}, warn(obj, msg) { warnings.push({ obj, msg }); } };
stubLogger.child = () => stubLogger;
const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('../src/db/connection', {
  query: fakeQuery,
  transaction: (fn) => fn({ query: fakeQuery }),
  isPostgres: true,
  getDb() {}, closeDb: async () => {}, exec: async () => {}, queryWithTimeout: fakeQuery,
});
stub('../src/logger', stubLogger);

const jobsRepo = require('../src/db/repositories/jobs');
const { absenceRemovalSkipAts, massRemovalHeld, ABSENT_REASON } = jobsRepo;

const COMPANY = { ats_slug: 'acme', career_url: null };
// `n` live jobs j0..j(n-1); the first `gone` of them have already been missing `prior` syncs.
function seed(n, gone, prior = 2) {
  db.jobs = Array.from({ length: n }, (_, i) => ({
    id: i + 1, external_id: `j${i}`, absent_syncs: i < gone ? prior : 0, removed_at: null, removed_reason: null,
  }));
  db.calls = [];
  warnings.length = 0;
}
// The incoming set: everything except the jobs already going missing.
const present = (n, gone) => Array.from({ length: n - gone }, (_, i) => ({
  external_id: `j${i + gone}`, title: 'Engineer', location: 'Remote', url: `https://example.com/${i + gone}`,
}));
const sync = (ats, n, gone, opts = {}) => jobsRepo.syncForCompany(1, ats, present(n, gone), { company: COMPANY, ...opts });

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

test('the reason written is absent_3_syncs', () => {
  assert.equal(ABSENT_REASON, 'absent_3_syncs');
});

test('normal case: a job missing a third sync is removed with removed_reason set', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(10, 2);
    const r = await sync('greenhouse', 10, 2);
    assert.equal(r.removed, 2);
    assert.equal(r.held, null);
    const gone = db.jobs.filter((j) => j.removed_at);
    assert.deepEqual(gone.map((j) => j.external_id), ['j0', 'j1']);
    for (const j of gone) assert.equal(j.removed_reason, 'absent_3_syncs');
    assert.ok(db.jobs.slice(2).every((j) => !j.removed_at && j.absent_syncs === 0), 'present jobs untouched');
  }));

test('a job missing fewer than three syncs is counted, not removed', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(10, 2, 1);
    const r = await sync('lever', 10, 2);
    assert.equal(r.removed, 0);
    assert.deepEqual(db.jobs.slice(0, 2).map((j) => j.absent_syncs), [2, 2]);
    assert.ok(!db.calls.some((s) => /^UPDATE jobs SET removed_at/.test(s)), 'no removal UPDATE when nothing is due');
    assert.ok(!db.calls.some((s) => /^SELECT count\(\*\) AS n FROM jobs WHERE company_id = \? AND removed_at IS NULL$/.test(s)), 'no live count when nothing is due');
  }));

test('removal stays opt-in: without SYNC_ABSENCE_REMOVAL=1 jobs are counted only', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: undefined, ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(10, 2);
    const r = await sync('greenhouse', 10, 2);
    assert.equal(r.removed, 0);
    assert.deepEqual(db.jobs.slice(0, 2).map((j) => j.absent_syncs), [3, 3]);
    assert.ok(db.jobs.every((j) => !j.removed_at));
  }));

test('workday is skip-listed by default: counted, never removed', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    for (const ats of ['workday', 'Workday']) {
      seed(10, 2);
      const r = await sync(ats, 10, 2);
      assert.equal(r.removed, 0, ats);
      assert.equal(r.held, 'skip_ats', ats);
      assert.deepEqual(db.jobs.slice(0, 2).map((j) => j.absent_syncs), [3, 3], `${ats}: still counted`);
      assert.ok(db.jobs.every((j) => !j.removed_at), `${ats}: nothing removed`);
      assert.ok(!db.calls.some((s) => /^UPDATE jobs SET removed_at/.test(s)), `${ats}: no removal statement`);
    }
  }));

test('the skip list comes from ABSENCE_REMOVAL_SKIP_ATS', async () => {
  await withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: 'greenhouse, Lever' }, async () => {
    for (const ats of ['greenhouse', 'lever']) {
      seed(10, 2);
      const r = await sync(ats, 10, 2);
      assert.equal(r.removed, 0, ats);
      assert.equal(r.held, 'skip_ats', ats);
      assert.deepEqual(db.jobs.slice(0, 2).map((j) => j.absent_syncs), [3, 3], `${ats}: still counted`);
    }
    seed(10, 2);
    assert.equal((await sync('workday', 10, 2)).removed, 2, 'workday removes once it is off the list');
  });
  await withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: '' }, async () => {
    seed(10, 2);
    assert.equal((await sync('workday', 10, 2)).removed, 2, 'an empty list skips nothing');
  });
  assert.deepEqual([...absenceRemovalSkipAts({})], ['workday']);
  assert.deepEqual([...absenceRemovalSkipAts({ ABSENCE_REMOVAL_SKIP_ATS: ' Workday ,,ashby ' })], ['workday', 'ashby']);
});

test('mass-removal guard: more than half of a 20+ job board is held and logged', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(30, 16);
    const r = await sync('ashby', 30, 16);
    assert.equal(r.removed, 0);
    assert.equal(r.held, 'mass_removal');
    assert.ok(db.jobs.every((j) => !j.removed_at), 'nothing removed');
    assert.deepEqual(db.jobs.slice(0, 16).map((j) => j.absent_syncs), Array(16).fill(3), 'still counted');
    assert.ok(!db.calls.some((s) => /^UPDATE jobs SET removed_at/.test(s)), 'no removal statement');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].obj, { companyId: 1, ats: 'ashby', doomed: 16, live: 30 });
    assert.match(warnings[0].msg, /held/);
  }));

test('mass-removal guard edges: exactly half removes; a board of 20 or fewer is not guarded', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(30, 15);
    assert.equal((await sync('ashby', 30, 15)).removed, 15, '15 of 30 is not more than half');
    seed(20, 15);
    assert.equal((await sync('ashby', 20, 15)).removed, 15, '20 live jobs is not more than 20');
    seed(21, 11);
    const r = await sync('ashby', 21, 11);
    assert.equal(r.removed, 0, '11 of 21 is held');
    assert.equal(r.held, 'mass_removal');
    assert.equal(massRemovalHeld(16, 30), true);
    assert.equal(massRemovalHeld(15, 30), false);
    assert.equal(massRemovalHeld(19, 20), false);
    assert.equal(massRemovalHeld(0, 1000), false);
  }));

test('partial and empty syncs neither count nor remove (unchanged)', () =>
  withEnv({ SYNC_ABSENCE_REMOVAL: '1', ABSENCE_REMOVAL_SKIP_ATS: undefined }, async () => {
    seed(10, 2);
    await sync('greenhouse', 10, 2, { partial: true });
    assert.deepEqual(db.jobs.slice(0, 2).map((j) => j.absent_syncs), [2, 2]);
    await jobsRepo.syncForCompany(1, 'greenhouse', [], { company: COMPANY });
    assert.deepEqual(db.jobs.map((j) => j.absent_syncs), [2, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.ok(db.jobs.every((j) => !j.removed_at));
  }));

test('the dry run applies the same skip list and guard (scripts/removal-dry-run.js)', () => {
  const { planRuleA } = require('../scripts/removal-dry-run');
  const due = [
    { company_id: '1', ats: 'greenhouse', company_name: 'A', doomed: 5 },   // 5 of 100: removed
    { company_id: '2', ats: 'greenhouse', company_name: 'B', doomed: 40 },  // 40 of 50: held
    { company_id: '3', ats: 'lever', company_name: 'C', doomed: 12 },       // 12 of 12, small board: removed
    { company_id: '4', ats: 'Workday', company_name: 'D', doomed: 900 },    // skip-listed
  ];
  const live = new Map([['1', 100], ['2', 50], ['3', 12]]);
  const { rows, held } = planRuleA(due, live, absenceRemovalSkipAts({}));
  const by = Object.fromEntries(rows.map((r) => [r.ats, r]));
  assert.deepEqual(by.greenhouse, { ats: 'greenhouse', skipped: false, companies: 1, remove: 5, heldCompanies: 1, held: 40, skippedJobs: 0 });
  assert.deepEqual(by.lever, { ats: 'lever', skipped: false, companies: 1, remove: 12, heldCompanies: 0, held: 0, skippedJobs: 0 });
  assert.deepEqual(by.workday, { ats: 'workday', skipped: true, companies: 0, remove: 0, heldCompanies: 0, held: 0, skippedJobs: 900 });
  assert.deepEqual(held.map((h) => [h.company_id, h.doomed, h.live]), [['2', 40, 50]]);
});
