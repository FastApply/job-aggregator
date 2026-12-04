/**
 * Versioned, online-safe schema migrations for Postgres.
 *
 * Why this exists. src/db/schema.js is a list of idempotent statements that the API runs on every
 * boot. That worked while the schema was small; on a 22M-row jobs table it is a hazard: any new
 * `CREATE INDEX` there is built inline on the next boot and blocks every write until it finishes,
 * and nothing records what was applied where (production got columns from out-of-band runs).
 *
 * schema.js is now the frozen baseline (test/schema-online.test.js). Every change after it is a
 * numbered file in migrations/, applied deliberately before the deploy that needs it:
 *
 *   migrations/0001_quality_daily.sql
 *   migrations/0002_jobs_posting_key.sql
 *
 * Rules the runner enforces:
 *   - Files are applied once, in version order, and recorded in schema_migrations with a checksum.
 *     Editing an applied file is refused (write a new migration instead).
 *   - Every migration runs with lock_timeout (default 5s). A DDL statement waiting for a lock
 *     queues every later query on that table behind it; on `jobs` that is a site-wide stall. With
 *     a lock timeout the migration fails fast and can be retried at a quiet moment.
 *   - statement_timeout is off for the migration session (index builds legitimately take minutes).
 *   - `-- migrate:no-transaction` runs the file outside a transaction, which CREATE/DROP INDEX
 *     CONCURRENTLY requires. Such a file must hold exactly one statement, so a failure never
 *     leaves half a file applied.
 *   - A Postgres advisory lock stops two runners applying at once.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../../migrations');
const NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const ADVISORY_KEY = 4815162342; // arbitrary, fixed: "schema migrations in progress"
const DEFAULT_LOCK_TIMEOUT = '5s';

function parseDirectives(sql) {
  const head = sql.split('\n').filter((l) => /^\s*--/.test(l)).join('\n');
  const lock = head.match(/--\s*migrate:lock-timeout\s+(\d+(?:ms|s|min))\b/i);
  return {
    noTransaction: /--\s*migrate:no-transaction\b/i.test(head),
    lockTimeout: lock ? lock[1] : DEFAULT_LOCK_TIMEOUT,
  };
}

// Statements in a file: a semicolon at the end of a line ends one, except inside a $$-quoted
// body (a plpgsql function's own semicolons). Comment-only lines are dropped.
function statements(sql) {
  const out = [];
  let cur = [];
  let inDollar = false;
  for (const line of sql.split('\n')) {
    if (!inDollar && /^\s*--/.test(line)) continue;
    cur.push(line);
    if ((line.match(/\$\$/g) || []).length % 2 === 1) inDollar = !inDollar;
    if (!inDollar && /;\s*$/.test(line)) {
      const s = cur.join('\n').trim().replace(/;\s*$/, '').trim();
      if (s) out.push(s);
      cur = [];
    }
  }
  const rest = cur.join('\n').trim();
  if (rest) out.push(rest);
  return out;
}

function load(dir = DIR) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const seen = new Map();
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const m = file.match(NAME);
    if (!m) throw new Error(`migration file name must be NNNN_snake_case.sql: ${file}`);
    if (seen.has(m[1])) throw new Error(`duplicate migration version ${m[1]}: ${seen.get(m[1])} and ${file}`);
    seen.set(m[1], file);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const d = parseDirectives(sql);
    const stmts = statements(sql);
    if (!stmts.length) throw new Error(`${file} has no statements`);
    if (d.noTransaction && stmts.length !== 1) {
      throw new Error(`${file} is no-transaction and must hold exactly one statement (has ${stmts.length})`);
    }
    out.push({ version: m[1], name: m[2], file, sql, statements: stmts, ...d,
      checksum: crypto.createHash('sha256').update(sql).digest('hex') });
  }
  return out;
}

// What to do, given the files and the rows already in schema_migrations.
function plan(migrations, appliedRows) {
  const applied = new Map(appliedRows.map((r) => [r.version, r]));
  const changed = migrations.filter((m) => applied.has(m.version) && applied.get(m.version).checksum !== m.checksum);
  const pending = migrations.filter((m) => !applied.has(m.version));
  const known = new Set(migrations.map((m) => m.version));
  const unknown = appliedRows.filter((r) => !known.has(r.version)).map((r) => r.version);
  return { pending, changed, unknown };
}

const ENSURE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  checksum    TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  duration_ms INTEGER
)`;

async function applied(client) {
  await client.query(ENSURE_TABLE);
  const { rows } = await client.query('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version');
  return rows;
}

async function applyOne(client, m) {
  const t0 = Date.now();
  await client.query(`SET lock_timeout = '${m.lockTimeout}'`);
  await client.query('SET statement_timeout = 0');
  const record = () => client.query(
    'INSERT INTO schema_migrations (version, name, checksum, duration_ms) VALUES ($1, $2, $3, $4)',
    [m.version, m.name, m.checksum, Date.now() - t0]);
  if (m.noTransaction) {
    await client.query(m.statements[0]);
    await record();
  } else {
    await client.query('BEGIN');
    try {
      for (const s of m.statements) await client.query(s);
      await record();
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }
  return Date.now() - t0;
}

// Apply every pending migration. Returns the list applied. Throws, applying nothing, if an applied
// file was edited.
async function migrateUp(client, { dir = DIR, dryRun = false, log = () => {} } = {}) {
  const migrations = load(dir);
  const p = plan(migrations, await applied(client));
  if (p.changed.length) {
    throw new Error(`applied migration(s) were edited after being applied: ${p.changed.map((m) => m.file).join(', ')}. Revert the edit and add a new migration.`);
  }
  if (p.unknown.length) log(`note: the database has migrations this checkout does not: ${p.unknown.join(', ')}`);
  if (dryRun || !p.pending.length) return p.pending;
  const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [ADVISORY_KEY]);
  if (!lock.ok) throw new Error('another migration run holds the lock');
  try {
    for (const m of p.pending) {
      log(`applying ${m.file}${m.noTransaction ? ' (no transaction)' : ''}, lock_timeout ${m.lockTimeout}`);
      try {
        const ms = await applyOne(client, m);
        log(`  done in ${ms} ms`);
      } catch (err) {
        if (/lock timeout/i.test(err.message)) {
          throw new Error(`${m.file}: could not get its lock within ${m.lockTimeout} (a long query holds the table). Nothing from this file was applied; retry later. ${err.message}`);
        }
        if (m.noTransaction && /CONCURRENTLY/i.test(m.sql)) {
          throw new Error(`${m.file} failed: ${err.message}. A failed CREATE INDEX CONCURRENTLY can leave an INVALID index; check pg_index.indisvalid and DROP INDEX CONCURRENTLY it before retrying.`);
        }
        throw new Error(`${m.file} failed: ${err.message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_KEY]).catch(() => {});
  }
  return p.pending;
}

module.exports = { load, plan, migrateUp, applied, parseDirectives, statements, DIR };
