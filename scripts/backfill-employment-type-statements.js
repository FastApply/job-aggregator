#!/usr/bin/env node
/**
 * Re-read the employment type the board GUESSED from a posting's text (extract.js,
 * extractEmploymentType), now that the guess reads a statement about the job, not the word.
 *
 *   DATABASE_URL=... NODE_ENV=production node scripts/backfill-employment-type-statements.js          # SHADOW
 *   DATABASE_URL=... NODE_ENV=production APPLY=1 node scripts/backfill-employment-type-statements.js  # armed
 *
 * The old guess read ExxonMobil's benefits ("leaves of absence and part-time work") and made 65 of
 * its 294 live postings Part-time, and "previous internship experience" an Internship. The new
 * guess cannot fix a stored row: a sync that guesses nothing keeps the stored type (COALESCE in
 * jobs.js), so this re-reads them once.
 *
 * A row changes only when its stored type is exactly what the OLD guess returns for its own title
 * and text (so it was guessed: a type the ATS sent rarely matches, and one a feed set from its ATS,
 * ats_facts_at, is never read) and the NEW guess says otherwise. The new answer is stored, or
 * nothing. The index trigger queues each changed row, so this waits while the outbox holds
 * MAX_OUTBOX rows. Walks the primary key, resumable from CKPT.
 * Env: BATCH (5000 ids per step) · MAX_OUTBOX (20000) · POLL_MS (20000) · CKPT
 */
const fs = require('fs');
const { stripHtml } = require('../src/utils/html');
const { extractEmploymentType, normalizeEmploymentType } = require('../src/utils/extract');
const { legacyEmploymentType } = require('./lib/legacy-employment-type');

/** Pure. The row's new type ('' for none), or null when it stays as stored. */
function reread(row) {
  const stored = row.employment_type;
  if (!stored || row.ats_facts_at) return null;
  const plain = stripHtml(row.description) || '';
  const old = normalizeEmploymentType(legacyEmploymentType(row.title, plain));
  if (old !== stored) return null;
  const fresh = normalizeEmploymentType(extractEmploymentType(row.title, plain));
  if (fresh === stored) return null;
  return fresh || '';
}

async function main() {
  const db = require('../src/db/connection');
  const run = db.queryWithTimeout
    ? (sql, params) => db.queryWithTimeout(sql, params, 120000)
    : (sql, params) => db.query(sql, params);
  const APPLY = process.env.APPLY === '1';
  const BATCH = parseInt(process.env.BATCH || '5000', 10);
  const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '20000', 10);
  const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
  const CKPT = process.env.CKPT || '/tmp/employment-type-statements.pos';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  console.log(`mode: ${APPLY ? 'APPLY' : 'SHADOW'}`);
  const { rows: [b] } = await run('SELECT MIN(id) AS lo, MAX(id) AS hi FROM jobs');
  let from = Number(b.lo) - 1;
  const hi = Number(b.hi);
  if (APPLY && fs.existsSync(CKPT)) {
    const saved = parseInt(fs.readFileSync(CKPT, 'utf8').trim(), 10);
    if (Number.isFinite(saved) && saved > from) from = saved;
  }
  let scanned = 0, changed = 0;
  const moves = {};
  const samples = [];
  while (from < hi) {
    const to = Math.min(from + BATCH, hi);
    const { rows } = await run(
      `SELECT id, title, employment_type, ats_facts_at, description FROM jobs
        WHERE id > ${from} AND id <= ${to} AND removed_at IS NULL
          AND employment_type IS NOT NULL AND ats_facts_at IS NULL
          AND description IS NOT NULL AND description <> 'N/A'`);
    scanned += rows.length;
    const fixes = [];
    for (const row of rows) {
      const fresh = reread(row);
      if (fresh === null) continue;
      fixes.push({ id: row.id, type: fresh || null });
      const move = `${row.employment_type} -> ${fresh || 'none'}`;
      moves[move] = (moves[move] || 0) + 1;
      if (samples.length < 40) samples.push(`${move} | ${row.title}`);
    }
    if (APPLY && fixes.length) {
      for (;;) {
        const { rows: [o] } = await run('SELECT COUNT(*)::int n FROM jobs WHERE index_dirty_at IS NOT NULL');
        if (o.n < MAX_OUTBOX) break;
        await sleep(POLL_MS);
      }
      for (const f of fixes) {
        await run('UPDATE jobs SET employment_type = $2 WHERE id = $1 AND ats_facts_at IS NULL', [f.id, f.type]);
      }
      fs.writeFileSync(CKPT, String(to));
    }
    changed += fixes.length;
    from = to;
    process.stdout.write(`\r${from}/${hi} scanned ${scanned} changed ${changed}`);
  }
  console.log(`\nscanned ${scanned} · ${APPLY ? 'changed' : 'would change'} ${changed}`);
  for (const [move, n] of Object.entries(moves).sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(8)}  ${move}`);
  console.log(samples.join('\n'));
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { reread };
