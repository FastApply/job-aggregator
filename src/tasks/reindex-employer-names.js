'use strict';
/**
 * Phase 2.5b: bring the search index's company names up to the employers' display names.
 *
 * The index writers store coalesce(employer display_name, board company_name) (src/utils/meili.js),
 * so any job synced from now on carries the employer's name. This pass handles the jobs already
 * indexed: it finds boards whose target name differs from the one the index holds
 * (companies.indexed_name, migrations/0021; NULL = the board's own name), marks their live jobs
 * dirty in chunks while the job outbox is below maxOutbox, and records the new name.
 *
 * The job outbox, not the company one: the company path re-indexes 20 boards per 5-minute sync
 * (~240/h), which for the ~75k boards renamed by Phase 2.4 is about 13 days; the job outbox
 * moves a few hundred thousand rows an hour. Runs after the hourly employer pass
 * (INDEX_EMPLOYER_NAMES=1) and by hand with scripts/reindex-employer-names.js. Re-runnable.
 */

// Boards whose indexed name is behind their employer's display name, busiest first.
const BEHIND_SQL = `
  SELECT c.id, coalesce(nullif(e.display_name, ''), c.company_name) AS target, coalesce(c.last_crawl_jobs, 0) AS jobs
    FROM companies c JOIN employers e ON e.id = c.employer_id
   WHERE c.canonical_id IS NULL
     AND coalesce(nullif(e.display_name, ''), c.company_name) IS DISTINCT FROM coalesce(c.indexed_name, c.company_name)
   ORDER BY coalesce(c.last_crawl_jobs, 0) DESC, c.id
   LIMIT $1`;

async function reindexEmployerNames(q, { apply = false, maxBoards = 20000, maxJobs = 300000, chunkJobs = 20000,
  maxOutbox = 40000, pollMs = 20000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const { rows: boards } = await q(BEHIND_SQL, [maxBoards]);
  const totals = { behind: boards.length, boards: 0, jobsMarked: 0, stoppedAtJobCap: false };
  if (!apply || !boards.length) return totals;

  // Group boards into chunks of about chunkJobs live jobs, each written after the outbox drains.
  let part = [], partJobs = 0;
  const flush = async () => {
    if (!part.length) return;
    for (;;) {
      const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
      if (o.n < maxOutbox) break;
      log(`job outbox at ${o.n} (limit ${maxOutbox}), waiting`);
      await sleep(pollMs);
    }
    const ids = part.map((b) => b.id);
    const m = await q(`UPDATE jobs SET index_dirty_at = now()
                        WHERE company_id = ANY($1::int[]) AND removed_at IS NULL AND index_dirty_at IS NULL`, [ids]);
    await q(`UPDATE companies c SET indexed_name = v.n FROM unnest($1::int[], $2::text[]) AS v(id, n) WHERE c.id = v.id`,
      [ids, part.map((b) => b.target)]);
    totals.jobsMarked += m.rowCount; totals.boards += part.length;
    log(`${totals.boards}/${boards.length} boards, ${totals.jobsMarked} jobs queued for re-index`);
    part = []; partJobs = 0;
  };
  for (const b of boards) {
    if (totals.jobsMarked + partJobs >= maxJobs) { totals.stoppedAtJobCap = true; break; }
    part.push(b); partJobs += Number(b.jobs) || 0;
    if (partJobs >= chunkJobs) await flush();
  }
  await flush();
  return totals;
}

module.exports = { reindexEmployerNames, BEHIND_SQL };
