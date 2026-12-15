/**
 * Freshness, Phase 1.6: search shows only jobs a crawl has confirmed recently.
 *
 * A live job whose last_seen_at is older than UNVERIFIED_AFTER_DAYS (7) is marked
 * (jobs.unverified_at, migration 0013) and queued for the search sync, which deletes it from the
 * index; the API's Postgres paths filter it too. It stays live in the table. When a crawl sees it
 * again, a trigger clears the mark and re-queues it, so it returns within one sync tick.
 *
 * Owner's decision 2026-12-06: 7 days. Workday was exempt while its crawls were throttled; owner's
 * decision 2026-12-15: no platform is exempt, so every job on the board is one a crawl confirmed
 * open within the window (that day 1.1M of 1.28M Workday jobs shown had not been seen in 7 days).
 * UNVERIFIED_EXEMPT_ATS (default '') can still exempt platforms.
 *
 * Which boards are scanned. Scanning every live job daily would read the whole table; instead a pass
 * walks the boards where a stale job can exist, through the company_id index:
 *   - no successful crawl in the window (never crawled, erroring, throttled, empty): their jobs are
 *     not being confirmed;
 *   - last crawl 'partial' (the adapter hit a cap): jobs past the cap are not seen;
 *   - platforms excluded from absence removal (ABSENCE_REMOVAL_SKIP_ATS): their crawls are known to
 *     miss jobs, and absence removal does not clean up after them.
 * A board crawled completely within the window needs no scan: a job it no longer lists gains
 * absent_syncs each crawl and is removed by the absence rule (src/db/repositories/jobs.js).
 *
 * Paced on the search outbox like every bulk writer here: each marked job is an index delete.
 *
 * Env: UNVERIFIED_AFTER_DAYS (7), UNVERIFIED_EXEMPT_ATS (''), UNVERIFIED_CHUNK (300 boards),
 *      UNVERIFIED_BATCH (5000 jobs per statement), MAX_OUTBOX (40000), POLL_MS (20000).
 */
const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '40000', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
const CHUNK = parseInt(process.env.UNVERIFIED_CHUNK || '300', 10);
const UNMARK_BATCH = 5000;
// Jobs per statement. A chunk of boards can hold tens of thousands of stale jobs (the first pass in
// prod pushed the outbox to 71k on a 40k limit), so each statement is capped and the outbox is
// checked between statements, not only between board chunks.
const MARK_BATCH = parseInt(process.env.UNVERIFIED_BATCH || '5000', 10);

const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function config(env = process.env) {
  const exempt = list(env.UNVERIFIED_EXEMPT_ATS ?? '');
  const always = list(env.ABSENCE_REMOVAL_SKIP_ATS).filter((a) => !exempt.includes(a));
  return { days: parseInt(env.UNVERIFIED_AFTER_DAYS || '7', 10), exempt, always };
}

const BOARDS_SQL = `
  SELECT id FROM companies
   WHERE id > $4 AND ats <> ALL($1::text[])
     AND (last_crawl_ok_at IS NULL
          OR last_crawl_ok_at < now() - make_interval(days => $2)
          OR last_crawl_outcome = 'partial'
          OR ats = ANY($3::text[])
          -- a main board crawled through several sites: absence is not counted for it
          -- (src/db/repositories/jobs.js, held 'multi_source'), so this pass is its cleanup.
          OR id IN (SELECT canonical_id FROM companies WHERE canonical_id IS NOT NULL AND status = 'active'))
   ORDER BY id LIMIT 5000`;

// Up to $4 stale jobs of one chunk of boards. Sets index_dirty_at itself: unverified_at is not a
// watched column.
const MARK_SQL = `
  UPDATE jobs SET unverified_at = now(), index_dirty_at = now()
   WHERE id IN (SELECT id FROM jobs
                 WHERE company_id = ANY($1::int[]) AND removed_at IS NULL AND unverified_at IS NULL
                   AND last_seen_at < now() - make_interval(days => $2)
                   AND ats <> ALL($3::text[])
                 LIMIT $4)`;

// Marks that no longer apply: the platform became exempt, or the window grew. A job seen again is
// cleared by the trigger already; this is the safety net for everything else.
const UNMARK_SQL = `
  UPDATE jobs SET unverified_at = NULL, index_dirty_at = now()
   WHERE id IN (SELECT id FROM jobs
                 WHERE unverified_at IS NOT NULL AND removed_at IS NULL
                   AND (ats = ANY($1::text[]) OR last_seen_at >= now() - make_interval(days => $2))
                 LIMIT ${UNMARK_BATCH})`;

const OUTBOX_SQL = 'SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL';

async function waitForOutbox(q, { maxOutbox, pollMs, sleep, log }) {
  for (;;) {
    const { rows: [o] } = await q(OUTBOX_SQL);
    if (o.n < maxOutbox) return;
    log(`unverified: search outbox at ${o.n} (limit ${maxOutbox}), waiting`);
    await sleep(pollMs);
  }
}

/** One full pass: un-mark what no longer applies, then mark stale jobs board chunk by chunk. */
async function markUnverified(q, { env = process.env, chunk = CHUNK, batch = MARK_BATCH, maxOutbox = MAX_OUTBOX, pollMs = POLL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, shouldStop = () => false } = {}) {
  const { days, exempt, always } = config(env);
  let unmarked = 0;
  for (;;) {
    await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
    const r = await q(UNMARK_SQL, [exempt, days]);
    unmarked += r.rowCount;
    if (r.rowCount < UNMARK_BATCH) break;
  }

  let marked = 0, boards = 0, after = 0;
  for (;;) {
    const { rows } = await q(BOARDS_SQL, [exempt, days, always, after]);
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (let i = 0; i < rows.length; i += chunk) {
      const ids = rows.slice(i, i + chunk).map((b) => b.id);
      for (;;) {
        if (shouldStop()) return { marked, unmarked, boards, stopped: true };
        await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
        const r = await q(MARK_SQL, [ids, days, exempt, batch]);
        marked += r.rowCount;
        if (r.rowCount < batch) break;
      }
      boards += ids.length;
    }
  }
  return { marked, unmarked, boards };
}

module.exports = { markUnverified, config, BOARDS_SQL, MARK_SQL, UNMARK_SQL };
