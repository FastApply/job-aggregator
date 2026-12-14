#!/usr/bin/env node
'use strict';
/**
 * jobs.id int4 -> int8, online (docs/design/jobs-id-bigint.md, option A). Runs after
 * migrations/0028_jobs_id_bigint_prepare.sql (bigint sequence, id_big column, insert trigger).
 *
 *   node scripts/jobs-id-bigint.js status                              # where things stand (read only)
 *   node scripts/jobs-id-bigint.js backfill --confirm=<db-host>        # id_big = id on existing rows
 *   node scripts/jobs-id-bigint.js indexes  --confirm=<db-host>        # CONCURRENTLY: unique id_big, (ats, id_big)
 *   node scripts/jobs-id-bigint.js validate --confirm=<db-host>        # CHECK (id_big IS NOT NULL), validated online
 *   node scripts/jobs-id-bigint.js swap     --confirm=<db-host>        # one short transaction: id_big becomes id
 *   node scripts/jobs-id-bigint.js cleanup  --confirm=<db-host>        # drop the old int4 column
 *
 * Each phase checks the one before it and refuses to run early, so the order cannot be got wrong.
 * Only `swap` and `cleanup` take an ACCESS EXCLUSIVE lock, for a moment each, behind lock_timeout:
 * a busy table makes them fail fast instead of queueing every query on `jobs` behind them. Retry
 * at a quiet moment.
 *
 * backfill: paced UPDATEs in primary-key order, resumable (it only touches rows still NULL). It sets
 * session_replication_role = replica per batch when the role may (superuser), which skips the
 * per-row search_vector and index-dirty triggers; id_big is no indexed field, so search is
 * unaffected either way. A batch that deadlocks with a crawl is retried (up to 8 tries).
 * Env: BATCH (1000), PAUSE_MS (50).
 */
const { Pool } = require('pg');

const PHASES = ['status', 'backfill', 'indexes', 'validate', 'swap', 'cleanup'];
const USAGE = `usage: jobs-id-bigint.js <${PHASES.join('|')}> [--confirm=<db-host>]`;
const BATCH = parseInt(process.env.BATCH || '1000', 10);   // small: fewer rows to collide with a crawl
const PAUSE_MS = parseInt(process.env.PAUSE_MS || '50', 10);
const n = (v) => Number(v).toLocaleString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const [phase, ...rest] = argv;
  if (!PHASES.includes(phase)) throw new Error(USAGE);
  let confirm = null;
  for (const a of rest) {
    if (a.startsWith('--confirm=')) confirm = a.slice('--confirm='.length).trim().toLowerCase();
    else throw new Error(`unknown argument "${a}"\n${USAGE}`);
  }
  if (phase === 'status' && confirm) throw new Error('status is read only; drop --confirm');
  return { phase, confirm };
}

// The swap, statement by statement. Order matters:
//  - SET NOT NULL is instant because the validated CHECK already proves it (PG12+).
//  - The sequence must be OWNED BY the new id before the old column is ever dropped: dropping the
//    column a sequence is owned by drops the sequence.
//  - The copy trigger reads NEW.id_big, a name that stops existing at the rename: dropped here.
//  - ADD PRIMARY KEY USING INDEX renames jobs_id_big_key to jobs_pkey.
const SWAP_SQL = [
  "SET LOCAL lock_timeout = '5s'",
  'LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE',
  'ALTER TABLE jobs ALTER COLUMN id_big SET NOT NULL',
  'DROP TRIGGER IF EXISTS trig_jobs_id_big ON jobs',
  'ALTER TABLE jobs DROP CONSTRAINT jobs_pkey',
  'ALTER TABLE jobs ALTER COLUMN id DROP DEFAULT',
  'ALTER TABLE jobs ALTER COLUMN id DROP NOT NULL',
  'ALTER TABLE jobs RENAME COLUMN id TO id_int',
  'ALTER TABLE jobs RENAME COLUMN id_big TO id',
  'ALTER TABLE jobs ADD CONSTRAINT jobs_pkey PRIMARY KEY USING INDEX jobs_id_big_key',
  "ALTER TABLE jobs ALTER COLUMN id SET DEFAULT nextval('jobs_id_seq'::regclass)",
  'ALTER SEQUENCE jobs_id_seq OWNED BY jobs.id',
  'ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_id_big_nn',
  'DROP INDEX IF EXISTS idx_jobs_desc_backfill',
  'ALTER INDEX idx_jobs_desc_backfill_big RENAME TO idx_jobs_desc_backfill',
  'DROP FUNCTION IF EXISTS jobs_copy_id_big()',
];

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };

async function state(q) {
  const cols = (await q(`SELECT column_name, data_type FROM information_schema.columns
                          WHERE table_name = 'jobs' AND column_name IN ('id', 'id_big', 'id_int')`)).rows;
  const type = Object.fromEntries(cols.map((c) => [c.column_name, c.data_type]));
  const { rows: [seq] } = await q(`SELECT data_type, last_value FROM pg_sequences WHERE sequencename = 'jobs_id_seq'`);
  const idx = Object.fromEntries((await q(`SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname IN ('jobs_id_big_key', 'idx_jobs_desc_backfill_big')`)).rows.map((r) => [r.relname, r.indisvalid]));
  const { rows: [chk] } = await q(`SELECT convalidated FROM pg_constraint WHERE conname = 'jobs_id_big_nn' AND conrelid = 'jobs'::regclass`);
  const { rows: [trg] } = await q(`SELECT 1 AS ok FROM pg_trigger WHERE tgname = 'trig_jobs_id_big' AND tgrelid = 'jobs'::regclass`);
  return { type, seq, idx, check: chk ? (chk.convalidated ? 'validated' : 'not valid') : null, trigger: !!trg };
}

async function nullsLeft(q) {
  // Uses the unique index once it exists; a seq scan before that, which only status/backfill do.
  const { rows: [r] } = await q('SELECT count(*) AS n FROM jobs WHERE id_big IS NULL');
  return Number(r.n);
}

async function main() {
  const { phase, confirm } = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error(`DATABASE_URL is not set.\n${USAGE}`);
  const host = hostOf(url);
  if (phase !== 'status' && confirm !== host) throw new Error(`${phase} needs --confirm=${host}   (it writes to ${host})`);
  const pool = new Pool({ connectionString: url, max: 1, ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : false });
  const client = await pool.connect();
  const q = (sql, p) => client.query(sql, p);
  try {
    await q('SET statement_timeout = 0');
    const s = await state(q);
    const prepared = s.type.id_big === 'bigint' && s.trigger;
    const swapped = s.type.id === 'bigint';
    console.log(`host ${host} | jobs.id ${s.type.id}${s.type.id_big ? ` | id_big ${s.type.id_big}` : ''}${s.type.id_int ? ` | id_int ${s.type.id_int}` : ''}`
      + ` | sequence ${s.seq.data_type} at ${n(s.seq.last_value)} | trigger ${s.trigger ? 'on' : 'off'}`
      + ` | unique index ${s.idx.jobs_id_big_key === undefined ? 'none' : s.idx.jobs_id_big_key ? 'valid' : 'INVALID'}`
      + ` | check ${s.check || 'none'}`);

    if (phase === 'status') {
      if (prepared) console.log(`rows still without id_big: ${n(await nullsLeft(q))}`);
      if (swapped) console.log(s.type.id_int ? 'Swapped. Next: cleanup.' : 'Done: jobs.id is bigint.');
      else if (!prepared) console.log('Not prepared. Next: npm run db:migrate (migrations/0028).');
      return;
    }
    if (swapped && phase !== 'cleanup') throw new Error('already swapped: jobs.id is bigint. Only cleanup is left.');
    if (!swapped && !prepared) throw new Error('not prepared: apply migrations/0028_jobs_id_bigint_prepare.sql first.');

    if (phase === 'backfill') {
      let last = 0, done = 0, replica = true, retries = 0;
      const t0 = Date.now();
      for (;;) {
        const { rows } = await q('SELECT id FROM jobs WHERE id > $1 AND id_big IS NULL ORDER BY id LIMIT $2', [last, BATCH]);
        if (!rows.length) break;
        const ids = rows.map((r) => r.id);
        let r;
        // A crawl updating the same rows can deadlock with a batch (2026-12-14 17:40, 1.7M rows in):
        // Postgres cancels one side. Roll back and retry the batch; give up only after several tries.
        for (let attempt = 1; ; attempt++) {
          try {
            await q('BEGIN');
            if (replica) {
              try { await q('SET LOCAL session_replication_role = replica'); } catch {
                replica = false; await q('ROLLBACK'); await q('BEGIN');
                console.log('  (not allowed to skip triggers: running with them)');
              }
            }
            r = await q('UPDATE jobs SET id_big = id WHERE id = ANY($1::bigint[]) AND id_big IS NULL', [ids]);
            await q('COMMIT');
            break;
          } catch (e) {
            await q('ROLLBACK').catch(() => {});
            if (attempt >= 8 || !/deadlock|lock timeout|could not serialize|canceling statement/i.test(e.message)) throw e;
            retries++;
            await sleep(1000 * attempt);
          }
        }
        done += r.rowCount; last = ids[ids.length - 1];
        process.stdout.write(`\r  backfilled ${n(done)}   at id ${n(last)}   ${n(Math.round(done / ((Date.now() - t0) / 1000 || 1)))}/s   retries ${retries}   `);
        if (PAUSE_MS) await sleep(PAUSE_MS);
      }
      console.log(`\nBackfill done: ${n(done)} rows. Left without id_big: ${n(await nullsLeft(q))}. Next: indexes.`);
    }

    if (phase === 'indexes') {
      // CONCURRENTLY cannot run in a transaction; an INVALID leftover from a failed build is dropped
      // and rebuilt.
      for (const [name, sql] of [
        ['jobs_id_big_key', 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS jobs_id_big_key ON jobs (id_big)'],
        ['idx_jobs_desc_backfill_big', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_desc_backfill_big ON jobs (ats, id_big) WHERE removed_at IS NULL AND description IS NULL'],
      ]) {
        if (s.idx[name] === false) { console.log(`  ${name} is INVALID from an earlier try: dropping`); await q(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`); }
        const t = Date.now();
        await q(sql);
        console.log(`  ${name}: built (${Math.round((Date.now() - t) / 1000)}s)`);
      }
      console.log('Next: validate.');
    }

    if (phase === 'validate') {
      if (s.idx.jobs_id_big_key !== true) throw new Error('the unique index on id_big is not built and valid: run indexes first.');
      const left = await nullsLeft(q);
      if (left) throw new Error(`${n(left)} rows still have no id_big: run backfill again.`);
      if (!s.check) {
        await q("SET lock_timeout = '5s'");
        await q('ALTER TABLE jobs ADD CONSTRAINT jobs_id_big_nn CHECK (id_big IS NOT NULL) NOT VALID');
        await q('RESET lock_timeout');
      }
      // VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes go on while it scans.
      await q('ALTER TABLE jobs VALIDATE CONSTRAINT jobs_id_big_nn');
      console.log('Check validated. Next: swap.');
    }

    if (phase === 'swap') {
      if (s.idx.jobs_id_big_key !== true) throw new Error('unique index not valid: run indexes.');
      if (s.idx.idx_jobs_desc_backfill_big !== true) throw new Error('(ats, id_big) index not valid: run indexes.');
      if (s.check !== 'validated') throw new Error('NOT NULL check not validated: run validate.');
      await q('BEGIN');
      try {
        for (const sql of SWAP_SQL) await q(sql);
        await q('COMMIT');
      } catch (e) {
        await q('ROLLBACK');
        throw new Error(`swap rolled back, nothing changed: ${e.message}${/lock timeout/i.test(e.message) ? ' (the table was busy: retry at a quieter moment)' : ''}`);
      }
      const after = await state(q);
      console.log(`Swapped: jobs.id is ${after.type.id}, sequence ${after.seq.data_type}. The old column is id_int. Next: cleanup.`);
    }

    if (phase === 'cleanup') {
      if (!swapped) throw new Error('not swapped yet.');
      if (!s.type.id_int) { console.log('Nothing to clean up.'); return; }
      const { rows: [own] } = await q(`SELECT a.attname FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
         WHERE d.objid = 'jobs_id_seq'::regclass AND d.refobjid = 'jobs'::regclass`);
      if (!own || own.attname !== 'id') throw new Error(`jobs_id_seq is owned by ${own ? own.attname : 'nothing'}, not id: dropping id_int could drop the sequence. Fix ownership first.`);
      await q("SET lock_timeout = '5s'");
      await q('ALTER TABLE jobs DROP COLUMN id_int');
      console.log('Dropped id_int (catalog only; the space returns as rows are rewritten). Done.');
    }
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { parseArgs, SWAP_SQL, PHASES };
