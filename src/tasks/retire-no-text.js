'use strict';
/**
 * Clear the jobs without text out of search (utils/job-text.js, owner decision 2026-12-11). The rules
 * already stop new ones: the crawl does not store a posting that can never get text
 * (jobs.noTextSkip), the description backfill retires a posting it finds empty, and search and the
 * API show only jobs with text. This pass is for the rows stored before those rules. Re-runnable.
 *
 *   retire  live rows that will never get text: marked empty ('N/A', or ''), or without text on a
 *           platform with no description fetcher (Paycom, ADP, Manatal...). removed_at = now(),
 *           removed_reason 'no_description'. The outbox trigger fires on removed_at, so the search
 *           sync deletes them from the index. Nothing is deleted from the table.
 *   hide    live, shown rows still waiting for the description backfill (NULL text on a platform
 *           that has a fetcher: Oracle, Taleo, Workday...). Only queued for the search sync
 *           (index_dirty_at), which now deletes a job without text from the index; the row stays live
 *           and returns to search when its text arrives (migrations/0027).
 *
 * Writes go in chunks, each after the search outbox is below maxOutbox, locking rows in id order as
 * the other writers do, and a deadlock is retried (apply-enrichments.withDeadlockRetry).
 */
const { LATER_TEXT_ATS, NO_TEXT_MARK, NO_TEXT_REASON } = require('../utils/job-text');
const { withDeadlockRetry } = require('./apply-enrichments');

async function retireNoText(q, {
  dry = false, chunk = 5000, maxOutbox = 40000, pollMs = 20000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
} = {}) {
  // One sequential read: no index covers '' or 'N/A', and this runs once.
  const { rows } = await q(
    `SELECT id, ats, description IS NULL AS none, unverified_at IS NULL AS shown
       FROM jobs
      WHERE removed_at IS NULL AND (description IS NULL OR description IN ('', '${NO_TEXT_MARK}'))`
  );
  const retire = [];
  const hide = [];
  const perAts = {};
  for (const r of rows) {
    const ats = String(r.ats || '').toLowerCase();
    const later = r.none && LATER_TEXT_ATS.has(ats);
    if (later && !r.shown) continue; // already out of search; the backfill decides its fate
    (later ? hide : retire).push(Number(r.id));
    const t = (perAts[ats] ||= { retire: 0, hide: 0 });
    t[later ? 'hide' : 'retire']++;
  }
  const totals = { dry, candidates: rows.length, retire: retire.length, hide: hide.length, retired: 0, hidden: 0, perAts };
  if (dry) return totals;

  const waitOutbox = async () => {
    for (;;) {
      const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
      if (o.n < maxOutbox) return;
      log(`job outbox at ${o.n} (limit ${maxOutbox}), waiting`);
      await sleep(pollMs);
    }
  };
  const lockSql = `j.id IN (SELECT id FROM jobs WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE)`;
  const run = async (ids, sql, key) => {
    ids.sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i += chunk) {
      await waitOutbox();
      const r = await withDeadlockRetry(() => q(sql, [ids.slice(i, i + chunk)]), { sleep });
      totals[key] += r.rowCount || 0;
      log(`${key} ${totals[key]} of ${ids.length}`);
    }
  };
  // The text conditions are repeated on the write: a row whose text arrived since the read is left alone.
  await run(retire, `UPDATE jobs j SET removed_at = now(), removed_reason = '${NO_TEXT_REASON}'
                      WHERE ${lockSql} AND j.removed_at IS NULL
                        AND (j.description IS NULL OR j.description IN ('', '${NO_TEXT_MARK}'))`, 'retired');
  await run(hide, `UPDATE jobs j SET index_dirty_at = now()
                    WHERE ${lockSql} AND j.description IS NULL AND j.index_dirty_at IS NULL`, 'hidden');
  return totals;
}

module.exports = { retireNoText };
