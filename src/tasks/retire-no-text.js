'use strict';
/**
 * Clear the jobs without text out of search (utils/job-text.js, owner decision 2026-12-11). The rules
 * already stop new ones: the crawl does not store a posting that can never get text and stores a stub
 * as none (jobs.syncForCompany), the description backfill retires a posting it finds empty, and search
 * and the API show only jobs with text. This pass is for the rows stored before those rules.
 * Re-runnable.
 *
 *   retire  live rows that will never get text: marked empty ('N/A', ''), without text on a platform
 *           with no description fetcher (Paycom, ADP, Manatal...), or a stub there (an empty
 *           template, under MIN_LETTERS letters; its text becomes 'N/A' so a crawl does not bring it
 *           back). removed_at = now(), removed_reason 'no_description'. The outbox trigger fires on
 *           removed_at, so the search sync deletes them from the index. Nothing is deleted.
 *   clear   stubs on a platform with a fetcher: the text is set to NULL, so the backfill fetches the
 *           posting again (and retires it if its fetcher finds it gone), and the text trigger (migrations/0027)
 *           queues the job, so the sync deletes it from the index meanwhile.
 *   hide    live, shown rows still waiting for the backfill (NULL text on a platform with a fetcher:
 *           Oracle, Taleo, Workday...). Only queued for the search sync (index_dirty_at); the row
 *           stays live and returns to search when its text arrives.
 *
 * Writes go in chunks, each after the search outbox is below maxOutbox, locking rows in id order as
 * the other writers do, and a deadlock is retried (apply-enrichments.withDeadlockRetry).
 */
const { LATER_TEXT_ATS, NO_TEXT_MARK, NO_TEXT_REASON, MIN_LETTERS, hasText } = require('../utils/job-text');
const { withDeadlockRetry } = require('./apply-enrichments');

// A stub is short: the longest empty template seen was 696 characters (Cognizant on Taleo).
const STUB_MAX_BYTES = 1500;

// Lock rows in id order, as the other writers do.
const LOCK_SQL = `j.id IN (SELECT id FROM jobs WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE)`;

/** run(ids, sql, key): sql over ids in chunks, each after the search outbox is below maxOutbox. */
function pacedWriter(q, totals, { chunk, maxOutbox, pollMs, sleep, log }) {
  const waitOutbox = async () => {
    for (;;) {
      const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
      if (o.n < maxOutbox) return;
      log(`job outbox at ${o.n} (limit ${maxOutbox}), waiting`);
      await sleep(pollMs);
    }
  };
  return async (ids, sql, key, extra = []) => {
    ids.sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i += chunk) {
      await waitOutbox();
      const r = await withDeadlockRetry(() => q(sql, [ids.slice(i, i + chunk), ...extra]), { sleep });
      totals[key] += r.rowCount || 0;
      log(`${key} ${totals[key]}`);
    }
  };
}

async function retireNoText(q, {
  dry = false, chunk = 5000, maxOutbox = 40000, pollMs = 20000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
} = {}) {
  // Two sequential reads: no index covers these, and this runs once. Stubs are found in SQL (short,
  // few letters once markup is gone) and confirmed with the same hasText the crawl uses.
  const { rows } = await q(
    `SELECT id, ats, description IS NULL AS none, unverified_at IS NULL AS shown
       FROM jobs
      WHERE removed_at IS NULL AND (description IS NULL OR description IN ('', '${NO_TEXT_MARK}'))`
  );
  const { rows: stubs } = await q(
    `SELECT id, ats, description
       FROM jobs
      WHERE removed_at IS NULL AND description IS NOT NULL AND description NOT IN ('', '${NO_TEXT_MARK}')
        AND octet_length(description) < ${STUB_MAX_BYTES}
        AND length(regexp_replace(regexp_replace(description, '<[^>]*>|&[#a-zA-Z0-9]+;', ' ', 'g'),
                                  '[^[:alpha:]]', '', 'g')) < ${MIN_LETTERS}`
  );
  const retire = [];
  const retireStub = [];
  const clear = [];
  const hide = [];
  const perAts = {};
  const count = (ats, key) => { (perAts[ats] ||= { retire: 0, clear: 0, hide: 0 })[key]++; };
  for (const r of rows) {
    const ats = String(r.ats || '').toLowerCase();
    const later = r.none && LATER_TEXT_ATS.has(ats);
    if (later && !r.shown) continue; // already out of search; the backfill decides its fate
    (later ? hide : retire).push(Number(r.id));
    count(ats, later ? 'hide' : 'retire');
  }
  for (const r of stubs) {
    if (hasText(r.description)) continue;
    const ats = String(r.ats || '').toLowerCase();
    const later = LATER_TEXT_ATS.has(ats);
    (later ? clear : retireStub).push(Number(r.id));
    count(ats, later ? 'clear' : 'retire');
  }
  const totals = {
    dry, candidates: rows.length + stubs.length, retire: retire.length + retireStub.length,
    clear: clear.length, hide: hide.length, retired: 0, cleared: 0, hidden: 0, perAts,
  };
  if (dry) return totals;

  const run = pacedWriter(q, totals, { chunk, maxOutbox, pollMs, sleep, log });
  // The text conditions are repeated on the write: a row whose text arrived since the read is left
  // alone (a stub replaced by a full text is past the size bound).
  const isStub = `j.description NOT IN ('', '${NO_TEXT_MARK}') AND octet_length(j.description) < ${STUB_MAX_BYTES}`;
  await run(retire, `UPDATE jobs j SET removed_at = now(), removed_reason = '${NO_TEXT_REASON}'
                      WHERE ${LOCK_SQL} AND j.removed_at IS NULL
                        AND (j.description IS NULL OR j.description IN ('', '${NO_TEXT_MARK}'))`, 'retired');
  await run(retireStub, `UPDATE jobs j SET description = '${NO_TEXT_MARK}', removed_at = now(), removed_reason = '${NO_TEXT_REASON}'
                          WHERE ${LOCK_SQL} AND j.removed_at IS NULL AND ${isStub}`, 'retired');
  await run(clear, `UPDATE jobs j SET description = NULL WHERE ${LOCK_SQL} AND j.removed_at IS NULL AND ${isStub}`, 'cleared');
  await run(hide, `UPDATE jobs j SET index_dirty_at = now()
                    WHERE ${LOCK_SQL} AND j.description IS NULL AND j.index_dirty_at IS NULL`, 'hidden');
  return totals;
}


/**
 * Put back jobs the description backfill retired on a fetch it misread (2026-12-12): Taleo pages
 * whose text holds an unencoded "%", Oracle's 'hcbt' tenant skipped unasked, and rows an older
 * backfill had marked empty that have text again. selectors: [{ ats, slugPrefix }], slugPrefix
 * optional (Oracle's tenant, 'hcbt.'). Only rows retired for no description at or after `since`
 * are taken: they were live then (an earlier removal keeps its own removed_at and reason).
 *
 * They go back to waiting for text (description NULL, live), which keeps them out of search; the
 * backfill fetches them again and retires the ones that are really gone, and the crawl retires a
 * posting that has left its board.
 */
async function unretireNoText(q, {
  since, selectors, dry = false, chunk = 5000, maxOutbox = 40000, pollMs = 20000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
} = {}) {
  if (!since || !selectors || !selectors.length) throw new Error('unretireNoText: since and selectors are required');
  // One read of every row retired for no text since `since`, matched to the selectors here.
  const { rows } = await q(
    `SELECT j.id, j.ats, lower(c.ats_slug) AS slug FROM jobs j JOIN companies c ON c.id = j.company_id
      WHERE j.removed_reason = '${NO_TEXT_REASON}' AND j.removed_at >= $1::timestamptz`, [since]);
  const ids = [];
  const perSelector = {};
  for (const sel of selectors) perSelector[sel.ats + (sel.slugPrefix ? `:${sel.slugPrefix}` : '')] = 0;
  for (const r of rows) {
    const sel = selectors.find((x) => x.ats === r.ats && (!x.slugPrefix || String(r.slug || '').startsWith(x.slugPrefix.toLowerCase())));
    if (!sel) continue;
    ids.push(Number(r.id));
    perSelector[sel.ats + (sel.slugPrefix ? `:${sel.slugPrefix}` : '')]++;
  }
  const totals = { dry, since, candidates: ids.length, perSelector, restored: 0 };
  if (dry) return totals;
  const run = pacedWriter(q, totals, { chunk, maxOutbox, pollMs, sleep, log });
  await run(ids, `UPDATE jobs j SET description = NULL, removed_at = NULL, removed_reason = NULL
                   WHERE ${LOCK_SQL} AND j.removed_reason = '${NO_TEXT_REASON}' AND j.removed_at >= $2::timestamptz`,
  'restored', [since]);
  return totals;
}

module.exports = { retireNoText, unretireNoText, STUB_MAX_BYTES };
