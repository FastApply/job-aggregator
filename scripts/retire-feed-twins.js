#!/usr/bin/env node
/**
 * Retire feed twins already stored (src/tasks/retire-feed-twins.js; the worker runs it daily with
 * DEDUPE_DAILY=1): live rows a job feed wrote for a posting whose ATS row is also live on the same
 * board (src/utils/feed-twins.js says why the feed copy is the wrong one).
 *
 * The Meili sync stops indexing a twin from the moment its row is next synced, and the demand
 * crawler no longer stores new ones; this pass is for the backlog, and for twins whose ATS row
 * was crawled after them. Re-runnable.
 *
 * Twins get removed_at = NOW() and removed_reason "feed twin of #<ATS row id>". The outbox
 * trigger fires on removed_at, so the Meili sync then deletes them from the index. Nothing is
 * deleted; the ATS row is untouched.
 *
 *   PG_STATEMENT_TIMEOUT=120000 DRY=1 node scripts/retire-feed-twins.js   # report only
 *   PG_STATEMENT_TIMEOUT=120000 node scripts/retire-feed-twins.js         # write
 *
 * PG_STATEMENT_TIMEOUT: the pool's 15s default (sized for the API) is too tight for the one
 * sequential candidate read (about a minute on the live board). Writes go in CHUNKs (5,000),
 * each after the search outbox is below MAX_OUTBOX (40,000).
 */
const { query, closeDb } = require('../src/db/connection');
const { retireFeedTwins } = require('../src/tasks/retire-feed-twins');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL (Postgres required)'); process.exit(1); }
  const t = await retireFeedTwins(query, {
    dry: process.env.DRY === '1',
    chunk: parseInt(process.env.CHUNK || '5000', 10),
    maxOutbox: parseInt(process.env.MAX_OUTBOX || '40000', 10),
    pollMs: parseInt(process.env.POLL_MS || '20000', 10),
    log: (m) => process.stderr.write(`  ${m}\n`),
  });
  console.log({ dry: t.dry, candidates: t.candidates, twins: t.twins, retired: t.retired });
  console.table(Object.entries(t.perAts).map(([ats, n]) => ({ ats, twins: n })).sort((a, b) => b.twins - a.twins));
  console.log('sample:', t.sample);
  await closeDb();
})().catch((e) => { console.error(e.message); process.exit(1); });
