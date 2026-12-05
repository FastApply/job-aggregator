#!/usr/bin/env node
/**
 * Fill jobs.posting_key ('<ats>:<lower(ats_slug)>:<external_id>', migrations/0010) on rows written
 * before the trigger existed. Live rows first; removed rows only with ALL=1.
 *
 *   DATABASE_URL=... node scripts/backfill-posting-key.js                     # dry run: counts
 *   DATABASE_URL=... APPLY=1 node scripts/backfill-posting-key.js             # fill live rows
 *   DATABASE_URL=... APPLY=1 ALL=1 node scripts/backfill-posting-key.js       # then removed rows too
 *   DATABASE_URL=... APPLY=1 MIN_ID=1 MAX_ID=5000000 node scripts/backfill-posting-key.js   # one slice
 *
 * Batches are primary-key ranges holding BATCH rows each. Production ids are sparse (on the local
 * copy 13.7M rows span ids 1..443M), so a fixed id step would mostly scan empty ranges; instead each
 * range ends at the BATCH-th id after its start, read from the primary key.
 *
 * Gentle on production:
 *   - Each batch is one bounded UPDATE. Its rows are locked with FOR UPDATE SKIP LOCKED, so the
 *     backfill never waits on (or deadlocks with) a crawler's transaction; a row a crawl holds is
 *     skipped and filled on a rerun. A run prints how many rows it left.
 *   - posting_key is not watched by the search-index trigger (jobs_mark_index_dirty), so nothing is
 *     queued for re-indexing. The run still waits whenever the index_dirty_at backlog reaches
 *     MAX_OUTBOX (defensive: some other writer may be filling it) and pauses PAUSE_MS between batches.
 *   - It sets only posting_key: no indexed or index-watched column changes. Run it BEFORE migration
 *     0011 builds the posting_key index, so an update can be HOT where its page has room.
 *   - Safe to stop and rerun: it only touches rows whose posting_key is still NULL.
 *
 * Rows whose company has no ats or slug (or an empty external_id) cannot be keyed and stay NULL;
 * the dry run counts them.
 *
 * Env: APPLY, ALL, BATCH (20000), PAUSE_MS (200), MAX_OUTBOX (40000), POLL_MS (20000),
 *      MIN_ID (1), MAX_ID (current max id).
 */
const { Pool } = require('pg');

const BATCH = parseInt(process.env.BATCH || '5000', 10); // ~5s of row locks per batch on production; crawls touching those rows wait
const PAUSE_MS = parseInt(process.env.PAUSE_MS || '200', 10);
const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '40000', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);

const KEY_EXPR = `c.ats || ':' || lower(c.ats_slug) || ':' || j.external_id`;
const KEYABLE = `c.ats <> '' AND c.ats_slug <> '' AND j.external_id <> ''`;
const liveCond = (live) => (live ? 'removed_at IS NULL' : 'removed_at IS NOT NULL');

// One batch: rows in [lo, hi] still missing a key, live or removed.
function updateSql(live) {
  return `
  UPDATE jobs j
     SET posting_key = ${KEY_EXPR}
    FROM companies c
   WHERE j.id IN (SELECT id FROM jobs
                   WHERE id BETWEEN $1 AND $2 AND posting_key IS NULL AND ${liveCond(live)}
                   FOR UPDATE SKIP LOCKED)
     AND j.posting_key IS NULL
     AND c.id = j.company_id AND ${KEYABLE}`;
}

// Dry run of the same batch: what the UPDATE would fill, and what it cannot.
function countSql(live) {
  return `
  SELECT count(*) FILTER (WHERE coalesce(${KEYABLE}, false))::int AS fillable,
         count(*) FILTER (WHERE NOT coalesce(${KEYABLE}, false))::int AS unkeyable
    FROM jobs j LEFT JOIN companies c ON c.id = j.company_id
   WHERE j.id BETWEEN $1 AND $2 AND j.posting_key IS NULL AND j.${liveCond(live)}`;
}

// The end of the range starting at lo: the BATCH-th id at or after lo (a primary-key index scan),
// or maxId when fewer than BATCH ids remain.
const RANGE_END_SQL = 'SELECT id FROM jobs WHERE id >= $1 AND id <= $2 ORDER BY id OFFSET $3 LIMIT 1';
const OUTBOX_SQL = 'SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL';

async function waitForOutbox(q, { maxOutbox, pollMs, sleep, log }) {
  for (;;) {
    const { rows: [o] } = await q(OUTBOX_SQL);
    if (o.n < maxOutbox) return o.n;
    log(`  search outbox at ${o.n.toLocaleString()} (limit ${maxOutbox.toLocaleString()}), waiting`);
    await sleep(pollMs);
  }
}

/**
 * Walk [minId, maxId] in ranges of `batch` rows. live=true fills live rows, false removed ones.
 * dryRun counts instead of updating (no outbox wait, no pause: it writes nothing).
 * Returns { ranges, filled, unkeyable } (unkeyable only counted in a dry run).
 */
async function backfillPass(q, { live = true, minId = 1, maxId, batch = BATCH, dryRun = true,
  pauseMs = PAUSE_MS, maxOutbox = MAX_OUTBOX, pollMs = POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  if (maxId == null) throw new Error('maxId is required');
  const out = { ranges: 0, filled: 0, unkeyable: 0 };
  let lo = minId;
  while (lo <= maxId) {
    const { rows: [end] } = await q(RANGE_END_SQL, [lo, maxId, batch - 1]);
    const hi = end ? Number(end.id) : maxId;
    if (dryRun) {
      const { rows: [c] } = await q(countSql(live), [lo, hi]);
      out.filled += c.fillable;
      out.unkeyable += c.unkeyable;
    } else {
      await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
      const r = await q(updateSql(live), [lo, hi]);
      out.filled += r.rowCount;
    }
    out.ranges++;
    if (out.ranges % 50 === 0 || hi >= maxId) {
      log(`  ${live ? 'live' : 'removed'} ids ..${hi.toLocaleString()} / ${maxId.toLocaleString()}: ` +
        `${dryRun ? 'would fill' : 'filled'} ${out.filled.toLocaleString()}` +
        (dryRun ? `, unkeyable ${out.unkeyable.toLocaleString()}` : ''));
    }
    lo = hi + 1;
    if (!dryRun && pauseMs > 0 && lo <= maxId) await sleep(pauseMs);
  }
  return out;
}

/** Live pass, then (all=true) the removed pass. */
async function backfill(q, { all = false, ...opts } = {}) {
  const live = await backfillPass(q, { ...opts, live: true });
  const removed = all ? await backfillPass(q, { ...opts, live: false }) : null;
  return { live, removed };
}

module.exports = { backfill, backfillPass, updateSql, countSql, RANGE_END_SQL, OUTBOX_SQL, KEY_EXPR };

if (require.main === module) {
  (async () => {
    if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
    const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: local ? false : { rejectUnauthorized: false },
      application_name: 'backfill-posting-key' });
    const client = await pool.connect();
    try {
      await client.query('SET statement_timeout = 0');
      const q = (sql, params) => client.query(sql, params);
      const { rows: [col] } = await q(`SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'jobs' AND column_name = 'posting_key'`);
      if (!col) throw new Error('jobs.posting_key does not exist: apply migration 0010 first');
      const apply = process.env.APPLY === '1';
      const all = process.env.ALL === '1';
      const minId = parseInt(process.env.MIN_ID || '1', 10);
      const maxId = process.env.MAX_ID ? parseInt(process.env.MAX_ID, 10)
        : Number((await q('SELECT coalesce(max(id), 0) AS m FROM jobs')).rows[0].m);
      console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ids ${minId.toLocaleString()}..${maxId.toLocaleString()}, batch ${BATCH}, ` +
        `${all ? 'live then removed rows' : 'live rows only (ALL=1 adds removed)'}`);
      const t0 = Date.now();
      const r = await backfill(q, { all, minId, maxId, dryRun: !apply, log: (s) => console.log(s) });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      for (const [name, p] of Object.entries(r)) {
        if (!p) continue;
        console.log(`${name}: ${p.ranges} ranges, ${apply ? 'filled' : 'would fill'} ${p.filled.toLocaleString()}` +
          (apply ? '' : `, cannot key ${p.unkeyable.toLocaleString()} (company without ats/slug)`));
      }
      if (apply) {
        const { rows: [left] } = await q(`SELECT count(*)::int AS n FROM jobs j JOIN companies c ON c.id = j.company_id
          WHERE j.id BETWEEN $1 AND $2 AND j.posting_key IS NULL AND j.removed_at IS NULL AND ${KEYABLE}`, [minId, maxId]);
        console.log(`live keyable rows still NULL in range: ${left.n.toLocaleString()}${left.n ? ' (locked by a crawl during the run; rerun)' : ''}`);
      }
      console.log(`${secs}s${apply ? '' : '. Nothing written; APPLY=1 to fill.'}`);
    } finally {
      client.release();
      await pool.end();
    }
  })().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
}
