#!/usr/bin/env node
/**
 * Read-only: live postings held by more than one live job row (same jobs.posting_key).
 *
 * A posting is keyed by its board and id ('<ats>:<lower(ats_slug)>:<external_id>', migrations/0010).
 * (external_id, company_id) is unique, so a key on two live rows means the board exists as two
 * company rows (slug differing only in case, or the board created twice). Those company groups are
 * the input for Phase 2's board merge, and the unique index on posting_key waits until this reports
 * zero.
 *
 *   DATABASE_URL=... node scripts/posting-key-duplicates.js
 *
 * Prints: live keys held by >1 live row, the rows involved, the rows a merge would retire (rows
 * minus keys), the company rows involved, the top TOP (20) keys with their company ids, and the
 * live rows still without a key (backfill progress). Env: TOP (20).
 */
const { Pool } = require('pg');

const TOP = parseInt(process.env.TOP || '20', 10);

const DUP_GROUPS = `
  SELECT posting_key, count(*)::int AS n, array_agg(DISTINCT company_id ORDER BY company_id) AS company_ids
    FROM jobs
   WHERE removed_at IS NULL AND posting_key IS NOT NULL
   GROUP BY posting_key
  HAVING count(*) > 1`;

// One pass over the duplicate groups (a CTE, read twice: totals and the distinct company rows).
const SUMMARY_SQL = `
  WITH d AS (${DUP_GROUPS})
  SELECT count(*)::int AS keys,
         coalesce(sum(n), 0)::bigint AS rows,
         coalesce(sum(n - 1), 0)::bigint AS surplus,
         (SELECT count(DISTINCT cid)::int FROM d, unnest(d.company_ids) AS cid) AS companies
    FROM d`;

const TOP_SQL = `${DUP_GROUPS}
   ORDER BY n DESC, posting_key
   LIMIT $1`;

const UNKEYED_SQL = 'SELECT count(*)::bigint AS n FROM jobs WHERE removed_at IS NULL AND posting_key IS NULL';

async function report(q, { top = TOP } = {}) {
  const { rows: [summary] } = await q(SUMMARY_SQL);
  const { rows: topKeys } = await q(TOP_SQL, [top]);
  const { rows: [unkeyed] } = await q(UNKEYED_SQL);
  return {
    keys: Number(summary.keys), rows: Number(summary.rows), surplus: Number(summary.surplus),
    companies: Number(summary.companies), top: topKeys, unkeyedLive: Number(unkeyed.n),
  };
}

module.exports = { report, DUP_GROUPS, SUMMARY_SQL, TOP_SQL, UNKEYED_SQL };

if (require.main === module) {
  (async () => {
    if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
    const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ssl: local ? false : { rejectUnauthorized: false },
      application_name: 'posting-key-duplicates' });
    const client = await pool.connect();
    try {
      await client.query('SET statement_timeout = 0');
      await client.query('BEGIN READ ONLY');
      const t0 = Date.now();
      const r = await report((sql, params) => client.query(sql, params));
      await client.query('COMMIT');
      console.log(`live posting_keys held by more than one live row: ${r.keys.toLocaleString()}`);
      console.log(`  rows involved: ${r.rows.toLocaleString()} (a merge would retire ${r.surplus.toLocaleString()})`);
      console.log(`  company rows involved: ${r.companies.toLocaleString()}`);
      console.log(`live rows without a posting_key: ${r.unkeyedLive.toLocaleString()}${r.unkeyedLive ? ' (backfill not finished, or company without ats/slug)' : ''}`);
      if (r.top.length) {
        console.log(`\ntop ${r.top.length}:`);
        for (const t of r.top) console.log(`  ${String(t.n).padStart(4)}  ${t.posting_key}  companies ${t.company_ids.join(',')}`);
      }
      console.log(`\n${((Date.now() - t0) / 1000).toFixed(1)}s, read-only`);
    } finally {
      client.release();
      await pool.end();
    }
  })().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
}
