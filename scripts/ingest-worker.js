#!/usr/bin/env node
/**
 * The `ingest` app (Coolify, branch main): runs the no-login aggregator pulls through the ingest
 * gate, so new employer boards reach production without the laptop. See
 * docs/design/ingest-on-server.md and deploy/coolify/README.md ("The ingest app").
 *
 *   node scripts/ingest-worker.js                        # scheduler (the app's start command)
 *   node scripts/ingest-worker.js --once nav             # run one source now, then exit
 *   node scripts/ingest-worker.js --once nav --dry-run   # classify only: writes nothing
 *
 * Env
 *   DATABASE_URL          production Postgres (required)
 *   NODE_ENV=production   TLS to Postgres, as the other apps
 *   INGEST_SOURCES        default platsbanken,nav,tyomarkkinatori
 *   INGEST_NORDIC_HOUR    UTC hour the daily slot opens, default 2
 *   INGEST_STATEMENT_TIMEOUT_MS  default 60000 (the gate's batched inserts and its 50k-row pages)
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID  alerts on a source turning needs_login / rate_limited / error
 *
 * Scheduler: every few minutes, each listed source whose last success is before today's slot
 * (src/ingest/schedule.js) runs, one source at a time. A restart after a successful run does not
 * rerun it; a source that failed is tried once per process per slot. SIGTERM stops the running
 * source at its next posting, flushes the boards it found, and exits (its cursor stays where the
 * source last saved it, so the next run resumes there).
 *
 * Needs migrations 0005_ingest_state and 0006_board_link_cache on the database
 * (scripts/db-migrate.js).
 */
const { Pool } = require('pg');
const logger = require('../src/logger');
const { runSource } = require('../src/ingest/runner');
const { slotStart, isDue } = require('../src/ingest/schedule');
const SOURCES = require('../src/ingest/sources');

const TICK_MS = 5 * 60 * 1000;
const STOP_GRACE_MS = parseInt(process.env.INGEST_STOP_GRACE_MS || '8000', 10);

const args = process.argv.slice(2);
const onceIdx = args.indexOf('--once');
const once = onceIdx >= 0 ? args[onceIdx + 1] : null;
const dryRun = args.includes('--dry-run');
const HOUR = parseInt(process.env.INGEST_NORDIC_HOUR || '2', 10);
const LIST = (process.env.INGEST_SOURCES || 'platsbanken,nav,tyomarkkinatori').split(',').map((s) => s.trim()).filter(Boolean);

if (!process.env.DATABASE_URL) { logger.fatal('DATABASE_URL is required'); process.exit(1); }
if (onceIdx >= 0 && !SOURCES[once]) { logger.fatal(`--once needs a source: ${Object.keys(SOURCES).join(' | ')}`); process.exit(1); }
const unknown = LIST.filter((s) => !SOURCES[s]);
if (unknown.length) { logger.fatal(`INGEST_SOURCES has unknown sources: ${unknown.join(', ')}`); process.exit(1); }
if (!(HOUR >= 0 && HOUR <= 23)) { logger.fatal('INGEST_NORDIC_HOUR must be 0..23'); process.exit(1); }

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 3,
  statement_timeout: parseInt(process.env.INGEST_STATEMENT_TIMEOUT_MS || '60000', 10),
  application_name: 'ingest',
});
pool.on('error', (e) => logger.error({ err: e.message }, 'idle pg client error'));
const q = (sql, params) => pool.query(sql, params);

let stopping = false;
let running = null; // the promise of the source in progress

async function runOne(name) {
  const r = await runSource(name, {
    q, dryRun, shouldStop: () => stopping,
    log: (msg) => logger.info({ source: name }, msg),
  });
  logger.info({ ...r }, `ingest ${name}: ${r.state} | seen ${r.seen} | skip ${r.skip} add ${r.add} revive ${r.revive} leave ${r.leave} | `
    + `added ${r.added} revived ${r.revived}${r.dryRun ? ' (dry run)' : ''} | ${Math.round(r.ms / 1000)}s${r.error ? ` | ${r.error}` : ''}`);
  return r;
}

const attempted = new Map(); // source -> slot start (ms) this process already tried
async function tick() {
  if (stopping || running) return;
  const now = new Date();
  const slot = slotStart(now, HOUR).getTime();
  try {
    const { rows } = await q('SELECT source, state, last_ok_at FROM ingest_source WHERE source = ANY($1)', [LIST]);
    const row = new Map(rows.map((x) => [x.source, x]));
    for (const name of LIST) {
      if (stopping) break;
      if (attempted.get(name) === slot) continue;
      if (!isDue(row.get(name) || null, now, HOUR)) {
        if (row.get(name) && row.get(name).state === 'needs_login' && attempted.get(name) !== slot) {
          logger.warn({ source: name }, `ingest ${name}: needs_login, skipped until run by hand (--once ${name})`);
          attempted.set(name, slot);
        }
        continue;
      }
      attempted.set(name, slot);
      running = runOne(name);
      try { await running; } finally { running = null; }
    }
  } catch (e) {
    logger.error({ err: e.message }, 'ingest tick failed');
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  logger.info({ sig }, 'ingest worker stopping');
  const force = setTimeout(() => { logger.warn('ingest worker: source did not stop in time, exiting'); process.exit(0); }, STOP_GRACE_MS);
  force.unref();
  if (running) await running.catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (once) {
  running = runOne(once);
  running.then((r) => pool.end().then(() => process.exit(['ok', 'stopped'].includes(r.state) ? 0 : 1)))
    .catch((e) => { logger.fatal({ err: e.message }, 'ingest --once failed'); process.exit(1); });
} else {
  if (dryRun) { logger.fatal('--dry-run only applies with --once <source>'); process.exit(1); }
  logger.info({ sources: LIST, hourUtc: HOUR }, 'ingest worker started');
  tick();
  setInterval(tick, TICK_MS);
}
