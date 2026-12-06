const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load, plan, migrateUp, parseDirectives, statements, DIR } = require('../src/db/migrations');

function tmpDir(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(d, name), sql);
  return d;
}

// A fake pg client: records every query, answers the few the runner reads.
function fakeClient(appliedRows = [], { failOn } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push(params ? [sql, params] : sql);
      if (failOn && String(sql).includes(failOn)) throw new Error('canceling statement due to lock timeout');
      if (/SELECT version, name, checksum/.test(sql)) return { rows: appliedRows };
      if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: true }] };
      return { rows: [] };
    },
  };
}

test('files load in version order with directives and checksums', () => {
  const d = tmpDir({
    '0002_b.sql': '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (x);\n',
    '0001_a.sql': '-- migrate:lock-timeout 2s\nCREATE TABLE a (x int);\nALTER TABLE a ADD COLUMN y int;\n',
  });
  const m = load(d);
  assert.deepEqual(m.map((x) => x.version), ['0001', '0002']);
  assert.equal(m[0].lockTimeout, '2s');
  assert.equal(m[0].noTransaction, false);
  assert.equal(m[0].statements.length, 2);
  assert.equal(m[1].noTransaction, true);
  assert.equal(m[1].lockTimeout, '5s', 'default lock timeout');
  assert.match(m[0].checksum, /^[0-9a-f]{64}$/);
});

test('bad names, duplicate versions and multi-statement no-transaction files are refused', () => {
  assert.throws(() => load(tmpDir({ 'add-thing.sql': 'SELECT 1;' })), /NNNN_snake_case/);
  assert.throws(() => load(tmpDir({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 2;' })), /duplicate migration version 0001/);
  assert.throws(() => load(tmpDir({ '0001_a.sql': '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY a ON t(x);\nCREATE INDEX CONCURRENTLY b ON t(y);\n' })),
    /exactly one statement/);
});

test('plan separates pending, edited-after-apply and unknown', () => {
  const m = load(tmpDir({ '0001_a.sql': 'SELECT 1;', '0002_b.sql': 'SELECT 2;' }));
  const p = plan(m, [{ version: '0001', checksum: 'something-else' }, { version: '0099', checksum: 'x' }]);
  assert.deepEqual(p.pending.map((x) => x.version), ['0002']);
  assert.deepEqual(p.changed.map((x) => x.version), ['0001']);
  assert.deepEqual(p.unknown, ['0099']);
});

test('an edited applied migration stops the run before anything is applied', async () => {
  const d = tmpDir({ '0001_a.sql': 'SELECT 1;', '0002_b.sql': 'SELECT 2;' });
  const c = fakeClient([{ version: '0001', checksum: 'stale' }]);
  await assert.rejects(migrateUp(c, { dir: d }), /edited after being applied/);
  assert.ok(!c.calls.some((q) => q === 'SELECT 2'), 'pending migration not run');
});

test('a transactional migration runs inside BEGIN/COMMIT with lock and statement timeouts set', async () => {
  const d = tmpDir({ '0001_a.sql': 'CREATE TABLE a (x int);\nALTER TABLE a ADD COLUMN y int;\n' });
  const c = fakeClient();
  const done = await migrateUp(c, { dir: d });
  assert.deepEqual(done.map((m) => m.version), ['0001']);
  const flat = c.calls.map((q) => (Array.isArray(q) ? q[0] : q));
  const i = (s) => flat.findIndex((q) => q.startsWith(s));
  assert.ok(i("SET lock_timeout = '5s'") >= 0);
  assert.ok(i('SET statement_timeout = 0') >= 0);
  assert.ok(i('BEGIN') < i('CREATE TABLE a') && i('ALTER TABLE a') < i('INSERT INTO schema_migrations') && i('INSERT INTO schema_migrations') < i('COMMIT'));
  assert.ok(i('SELECT pg_advisory_unlock') > i('COMMIT'), 'advisory lock released');
});

test('a no-transaction migration runs bare, and a lock timeout fails with a retry hint', async () => {
  const sql = '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS i ON jobs (x);\n';
  const ok = fakeClient();
  await migrateUp(ok, { dir: tmpDir({ '0001_i.sql': sql }) });
  assert.ok(!ok.calls.includes('BEGIN'), 'CONCURRENTLY cannot run in a transaction');
  const busy = fakeClient([], { failOn: 'CREATE INDEX' });
  await assert.rejects(migrateUp(busy, { dir: tmpDir({ '0001_i.sql': sql }) }), /could not get its lock within 5s/);
  assert.ok(!busy.calls.some((q) => Array.isArray(q) && /INSERT INTO schema_migrations/.test(q[0])), 'not recorded as applied');
});

test('dry run applies nothing', async () => {
  const c = fakeClient();
  const pending = await migrateUp(c, { dir: tmpDir({ '0001_a.sql': 'CREATE TABLE a (x int);' }), dryRun: true });
  assert.equal(pending.length, 1);
  assert.ok(!c.calls.some((q) => q === 'CREATE TABLE a (x int)'));
});

// Online-safety rules for the real migrations in this repo.
test('repository migrations are online-safe on large tables', () => {
  for (const m of load(DIR)) {
    for (const s of m.statements) {
      const onBig = /\bON\s+(?:public\.)?(jobs|companies)\b/i.test(s) || /\bTABLE\s+(?:public\.)?(jobs|companies)\b/i.test(s);
      if (/^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(s) && onBig) {
        assert.match(s, /CONCURRENTLY/i, `${m.file}: index on a large table must be CREATE INDEX CONCURRENTLY`);
        assert.ok(m.noTransaction, `${m.file}: CONCURRENTLY needs -- migrate:no-transaction`);
      }
      if (onBig) {
        assert.ok(!/ADD\s+COLUMN[^;]*\bDEFAULT\s+(now|clock_timestamp|random|gen_random_uuid)\s*\(/i.test(s),
          `${m.file}: a volatile DEFAULT rewrites the whole table; add the column NULL and backfill in batches`);
        assert.ok(!/SET\s+NOT\s+NULL/i.test(s), `${m.file}: SET NOT NULL scans the whole table under an exclusive lock; add a NOT VALID check constraint and VALIDATE it instead`);
      }
    }
  }
});

test('directive and statement parsing', () => {
  assert.deepEqual(parseDirectives('-- migrate:no-transaction\n-- migrate:lock-timeout 500ms\nSELECT 1;'), { noTransaction: true, lockTimeout: '500ms' });
  assert.deepEqual(statements('-- c\nSELECT 1;\nSELECT 2;\n'), ['SELECT 1', 'SELECT 2']);
});

test('a plpgsql function body stays one statement', () => {
  const sql = 'CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$\nBEGIN\n  NEW.x := 1;\n  RETURN NEW;\nEND $$ LANGUAGE plpgsql;\nSELECT 1;\n';
  const s = statements(sql);
  assert.equal(s.length, 2);
  assert.match(s[0], /^CREATE OR REPLACE FUNCTION[\s\S]*RETURN NEW;\nEND \$\$ LANGUAGE plpgsql$/);
  assert.equal(s[1], 'SELECT 1');
});

test('migration 0002 is one function definition that no longer watches role_category', () => {
  const m = load(DIR).find((x) => x.version === '0002');
  assert.equal(m.statements.length, 1);
  assert.ok(!/role_category/.test(m.statements[0].replace(/--.*$/gm, '')), 'role_category not in the watched columns');
  // and schema.js, which the API re-runs on boot, carries the same column list
  const schema = require('fs').readFileSync(require('path').join(__dirname, '../src/db/schema.js'), 'utf8');
  const fn = schema.slice(schema.indexOf('FUNCTION jobs_mark_index_dirty'), schema.indexOf('LANGUAGE plpgsql', schema.indexOf('FUNCTION jobs_mark_index_dirty')));
  assert.ok(!/(NEW|OLD)\.role_category/.test(fn), 'schema.js trigger does not watch role_category either');
});

test('migration 0003 compares workplace and employment type by normalized form', () => {
  const m = load(DIR).find((x) => x.version === '0003');
  assert.equal(m.statements.length, 1);
  const s = m.statements[0];
  for (const f of ['workplace_type', 'employment_type']) {
    for (const side of ['NEW', 'OLD']) {
      assert.match(s, new RegExp(`lower\\(regexp_replace\\(coalesce\\(${side}\\.${f}, ''\\)`), `${side}.${f} normalized`);
    }
  }
  assert.ok(!/(NEW|OLD)\.role_category/.test(s));
});

test('schema.js never drops or replaces a trigger on an existing database', () => {
  const schema = require('fs').readFileSync(require('path').join(__dirname, '../src/db/schema.js'), 'utf8');
  const code = schema.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/DROP TRIGGER/i.test(code), 'no DROP TRIGGER on boot (ACCESS EXCLUSIVE lock on jobs)');
  for (const fn of ['jobs_mark_index_dirty', 'companies_mark_index_dirty', 'jobs_search_update']) {
    assert.match(code, new RegExp(`ensureFunction\\('${fn}'`), `${fn} is created only when missing`);
  }
  for (const tg of ['trig_jobs_index_dirty', 'trig_companies_index_dirty', 'trig_jobs_search']) {
    assert.match(code, new RegExp(`ensureTrigger\\('${tg}'`), `${tg} is created only when missing`);
  }
  assert.match(code, /SCHEMA_BOOT_BACKFILLS === '1'/, 'full-table boot backfills are opt-in');
});

test('migration 0006 owns board_link_cache, with the columns nordic-resolve reads and writes', () => {
  const m = load(DIR).find((x) => x.version === '0006');
  assert.equal(m.name, 'board_link_cache');
  assert.equal(m.statements.length, 1);
  const s = m.statements[0];
  assert.match(s, /^CREATE TABLE IF NOT EXISTS board_link_cache \(/, 'idempotent: production may already have it');
  for (const col of ['url_key\\s+TEXT PRIMARY KEY', 'ats\\s+TEXT', 'slug\\s+TEXT', 'career_url\\s+TEXT', 'domain\\s+TEXT', 'resolved_at\\s+TIMESTAMPTZ DEFAULT now\\(\\)']) {
    assert.match(s, new RegExp(col));
  }
  const code = require('fs').readFileSync(require('path').join(__dirname, '../scripts/lib/nordic-resolve.js'), 'utf8');
  assert.ok(!/CREATE TABLE/i.test(code.replace(/^\s*\/\/.*$/gm, '')), 'nordic-resolve no longer creates the table at runtime');
  for (const col of ['url_key', 'ats', 'slug', 'career_url', 'domain']) assert.match(code, new RegExp(`\\b${col}\\b`));
});

test('migration 0008 adds companies.empty_since, nullable with no default (no table rewrite)', () => {
  const m = load(DIR).find((x) => x.version === '0008');
  assert.equal(m.name, 'board_empty_since');
  assert.equal(m.noTransaction, false);
  assert.deepEqual(m.statements, ['ALTER TABLE companies ADD COLUMN IF NOT EXISTS empty_since timestamptz']);
});

test('migration 0009 builds the url hash index online', () => {
  const m = load(DIR).find((x) => x.version === '0009');
  assert.equal(m.name, 'jobs_url_hash_index');
  assert.equal(m.noTransaction, true);
  assert.deepEqual(m.statements, ['CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_url_hash ON jobs USING hash (url)']);
});

test('migration 0010 adds posting_key (nullable, no default) and its trigger, in one transaction', () => {
  const m = load(DIR).find((x) => x.version === '0010');
  assert.equal(m.name, 'jobs_posting_key');
  assert.equal(m.noTransaction, false, 'trigger function and trigger go in a transactional file');
  assert.equal(m.statements.length, 3);
  const [col, fn, trig] = m.statements;
  assert.equal(col, 'ALTER TABLE jobs ADD COLUMN IF NOT EXISTS posting_key text');
  // the whole plpgsql function is ONE statement despite its inner semicolons
  assert.match(fn, /^CREATE OR REPLACE FUNCTION jobs_set_posting_key\(\) RETURNS trigger AS \$\$[\s\S]*END \$\$ LANGUAGE plpgsql$/);
  assert.match(fn, /c\.ats \|\| ':' \|\| lower\(c\.ats_slug\) \|\| ':' \|\| NEW\.external_id\s+INTO NEW\.posting_key/);
  assert.match(fn, /WHERE c\.id = NEW\.company_id/);
  assert.match(trig, /^CREATE OR REPLACE TRIGGER trig_jobs_posting_key\s+BEFORE INSERT OR UPDATE OF company_id, external_id ON jobs\s+FOR EACH ROW EXECUTE FUNCTION jobs_set_posting_key\(\)$/);
});

test('posting_key is not watched by the search-index trigger, so filling it never re-queues indexing', () => {
  const defs = load(DIR).filter((x) => x.statements.some((s) => /FUNCTION jobs_mark_index_dirty\(\)/.test(s)));
  assert.ok(defs.length >= 1);
  const latest = defs[defs.length - 1].statements.find((s) => /FUNCTION jobs_mark_index_dirty\(\)/.test(s));
  assert.ok(defs[defs.length - 1].version < '0010', 'no later migration redefines the index trigger');
  assert.match(latest, /NEW\.url/, 'sanity: this is the watched-column list');
  assert.ok(!/posting_key/.test(latest), 'posting_key not in the watched columns');
  const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.js'), 'utf8');
  const start = schema.indexOf('FUNCTION jobs_mark_index_dirty');
  assert.ok(!/posting_key/.test(schema.slice(start, schema.indexOf('LANGUAGE plpgsql', start))), 'nor in schema.js');
});


test('migration 0011 indexes live posting_keys online, not unique until Phase 2 merges duplicate boards', () => {
  const m = load(DIR).find((x) => x.version === '0011');
  assert.equal(m.name, 'jobs_posting_key_index');
  assert.equal(m.noTransaction, true);
  assert.deepEqual(m.statements, ['CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_posting_key_live ON jobs (posting_key) WHERE removed_at IS NULL']);
  assert.ok(!/UNIQUE/i.test(m.statements[0]));
});

test('migration 0012 also fires the posting_key trigger on removed_at, so a revived job gets its key', () => {
  const m = load(DIR).find((x) => x.version === '0012');
  assert.equal(m.name, 'posting_key_on_revive');
  assert.equal(m.noTransaction, false);
  assert.equal(m.statements.length, 1, 'trigger only: no table scan inside the migration');
  assert.match(m.statements[0], /^CREATE OR REPLACE TRIGGER trig_jobs_posting_key\s+BEFORE INSERT OR UPDATE OF company_id, external_id, removed_at ON jobs\s+FOR EACH ROW EXECUTE FUNCTION jobs_set_posting_key\(\)$/);
});
