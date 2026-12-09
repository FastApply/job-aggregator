'use strict';
/**
 * Retire feed twins already stored: live rows a job feed wrote for a posting whose ATS row is also
 * live on the same board (src/utils/feed-twins.js says why the feed copy is the wrong one). Run by
 * scripts/retire-feed-twins.js and daily by the worker (DEDUPE_DAILY=1).
 *
 * Twins get removed_at = NOW() and removed_reason "feed twin of #<ATS row id>"; the outbox trigger
 * fires on removed_at, so the search sync deletes them. Nothing is deleted; the ATS row is
 * untouched. Writes go in chunks, each after the search outbox is below maxOutbox.
 */
const { findFeedTwins, PARSERS } = require('../utils/feed-twins');

// One sequential read for the candidates (live rows of a recognised ATS that the ATS crawl did not
// write). Written so no index applies: the planner otherwise walks a partial "removed_at IS NULL"
// index with a random heap read per row, which ran past five minutes; the parallel sequential scan
// this forces takes about thirty seconds.
const CANDIDATES_SQL = `
  SELECT id, ats, external_id, url FROM jobs
   WHERE COALESCE(removed_at, 'infinity'::timestamp) = 'infinity'::timestamp
     AND (ats || '') = ANY($1::text[])
     AND (external_id NOT LIKE ats || '\\_%'
          -- A feed row filed under SmartRecruiters' prefix with the feed's id (8 digits, a sha):
          -- the posting ids the crawl keys on are 13 digits or more (isAtsRow reads the URL).
          OR (ats = 'smartrecruiters' AND external_id !~ '^smartrecruiters_[0-9]{12,}$'))`;

async function retireFeedTwins(q, { dry = false, chunk = 5000, maxOutbox = 40000, pollMs = 20000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, samples = 10 } = {}) {
  const { rows: candidates } = await q(CANDIDATES_SQL, [Object.keys(PARSERS)]);
  const totals = { dry, candidates: candidates.length, twins: 0, retired: 0, perAts: {}, sample: [] };
  for (let i = 0; i < candidates.length; i += chunk) {
    const rows = candidates.slice(i, i + chunk);
    const twins = await findFeedTwins(rows, q);
    if (twins.size) {
      totals.twins += twins.size;
      for (const r of rows) if (twins.has(r.id)) {
        totals.perAts[r.ats] = (totals.perAts[r.ats] || 0) + 1;
        if (totals.sample.length < samples) totals.sample.push({ twin: r.id, ats_row: twins.get(r.id), url: r.url });
      }
      if (!dry) {
        for (;;) {
          const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
          if (o.n < maxOutbox) break;
          log(`search outbox at ${o.n} (limit ${maxOutbox}), waiting`);
          await sleep(pollMs);
        }
        const ids = [...twins.keys()];
        totals.retired += (await q(
          `UPDATE jobs SET removed_at = NOW(), removed_reason = v.reason
             FROM unnest($1::bigint[], $2::text[]) AS v(id, reason)
            WHERE jobs.id = v.id AND jobs.removed_at IS NULL`,
          [ids, ids.map((id) => `feed twin of #${twins.get(id)}`)])).rowCount;
      }
    }
    if ((i / chunk) % 20 === 0) log(`checked ${Math.min(i + chunk, candidates.length)}/${candidates.length}, twins ${totals.twins}`);
  }
  return totals;
}

module.exports = { retireFeedTwins, CANDIDATES_SQL };
