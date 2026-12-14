'use strict';
// jobs.id int4 -> int8 (docs/design/jobs-id-bigint.md). The swap runs once, on production, so its
// order and its preconditions are pinned here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseArgs, SWAP_SQL, PHASES } = require('../scripts/jobs-id-bigint');

const read = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');

test('phases and arguments', () => {
  assert.deepEqual(PHASES, ['status', 'backfill', 'indexes', 'validate', 'swap', 'cleanup']);
  assert.deepEqual(parseArgs(['status']), { phase: 'status', confirm: null });
  assert.deepEqual(parseArgs(['swap', '--confirm=DB.host']), { phase: 'swap', confirm: 'db.host' });
  assert.throws(() => parseArgs(['status', '--confirm=x']), /read only/);
  assert.throws(() => parseArgs(['go']), /usage/);
  assert.throws(() => parseArgs(['swap', '--force']), /unknown argument/);
});

test('the swap: lock first, fail fast, and the sequence owned by the new id', () => {
  const at = (s) => { const i = SWAP_SQL.findIndex((x) => x.includes(s)); assert.ok(i >= 0, s); return i; };
  assert.equal(at('lock_timeout'), 0);
  assert.equal(at('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE'), 1);
  // The copy trigger reads NEW.id_big: gone before that name stops existing.
  assert.ok(at('DROP TRIGGER IF EXISTS trig_jobs_id_big') < at('RENAME COLUMN id_big TO id'));
  assert.ok(at('RENAME COLUMN id TO id_int') < at('RENAME COLUMN id_big TO id'));
  assert.ok(at('PRIMARY KEY USING INDEX jobs_id_big_key') > at('RENAME COLUMN id_big TO id'));
  // Dropping a column drops the sequence it owns: ownership moves in the same transaction.
  assert.ok(at('OWNED BY jobs.id') > at('RENAME COLUMN id_big TO id'));
  assert.ok(at('SET DEFAULT nextval') > at('RENAME COLUMN id_big TO id'));
  // The old column stops getting values: no default and nullable, or every insert would fail.
  assert.ok(at('ALTER COLUMN id DROP DEFAULT') < at('RENAME COLUMN id TO id_int'));
  assert.ok(at('ALTER COLUMN id DROP NOT NULL') < at('RENAME COLUMN id TO id_int'));
  assert.ok(SWAP_SQL.every((s) => !/CONCURRENTLY/.test(s)), 'no concurrent build inside the transaction');
});

test('migration 0028: bigint sequence, shadow column, insert-only trigger', () => {
  const sql = read('migrations/0028_jobs_id_bigint_prepare.sql');
  assert.match(sql, /ALTER SEQUENCE jobs_id_seq AS bigint/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS id_big bigint;/);
  assert.match(sql, /BEFORE INSERT ON jobs/);
  assert.doesNotMatch(sql, /BEFORE INSERT OR UPDATE/);
  assert.doesNotMatch(sql, /CONCURRENTLY/, 'runs in a transaction');
});

test('job ids are bound as bigint, so ids past 2^31 still work', () => {
  // Statements on jobs bind job ids; the companies statements beside them bind company ids (int4, fine).
  const jobsStatements = read('src/tasks/board-merge.js').split('await q(').filter((st) => /UPDATE jobs/.test(st));
  assert.ok(jobsStatements.length >= 4);
  for (const st of jobsStatements) {
    assert.doesNotMatch(st, /(?<![\w.])id = ANY\(\$\d::int\[\]\)/, st.slice(0, 80));   // not company_id
    assert.doesNotMatch(st, /unnest\(\$1::int\[\][^)]*\) AS v\(id,/, st.slice(0, 80));
  }
  assert.match(read('src/tasks/sandbox-check.js'), /\(\$1::timestamp, \$2::bigint\)/);
  assert.match(read('src/tasks/meili-sync.js'), /id = ANY\(\$1::bigint\[\]\)/);
  assert.doesNotMatch(read('scripts/backfill-comeet-desc.js'), /2147483647/);
});
