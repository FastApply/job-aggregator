'use strict';
/**
 * Retire feed twins of Greenhouse postings that sit on the employer's own careers page
 * ("housecallpro.com/careers/open-positions/?gh_jid=4540960004"). src/utils/feed-twins.js now
 * recognises that form, so the Meili sync drops such a twin the next time its row is synced and
 * the demand crawler stops storing new ones; this pass is for the rows already stored, which are
 * never synced again on their own.
 *
 * Why: the twin carries the feed's own date. Housecall Pro's "Manager, Inside Sales" (first
 * published 2022-06-03) was served through its twin dated 2026-07-16 and applied to by First
 * Apply on 2026-11-25, past its 180-day window. Measured 2026-11-30 (read-only): 272 live pairs,
 * 230 twins dated later than the posting, 78 hiding a posting older than 180 days.
 *
 * Soft retire only (removed_at, removed_reason "feed twin of #<ATS row id>"), like
 * scripts/retire-feed-twins.js. SHADOW by default: it reports and writes nothing.
 *   DATABASE_URL=... node scripts/retire-greenhouse-page-twins.js           # shadow
 *   DATABASE_URL=... APPLY=1 node scripts/retire-greenhouse-page-twins.js   # retire
 */
const { query, closeDb } = require('../src/db/connection');
const { findFeedTwins } = require('../src/utils/feed-twins');

const APPLY = process.env.APPLY === '1';
const DAY = 24 * 60 * 60 * 1000;

(async () => {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL (Postgres required)'); process.exit(1); }
  // Live Greenhouse rows a feed wrote, on a page outside greenhouse.io that carries gh_jid
  // (about 1,400 rows; one sequential read of about a minute).
  const { rows: candidates } = await query(
    `SELECT id, ats, external_id, url, posted_at, first_seen_at FROM jobs
      WHERE removed_at IS NULL AND ats = 'greenhouse'
        AND external_id !~ '^greenhouse_'
        AND url ~ '[?&]gh_jid=[0-9]+'
        AND url !~* '^https?://([a-z0-9-]+\\.)*greenhouse\\.io/'`
  );
  const twins = await findFeedTwins(candidates, query);
  const ids = [...twins.keys()];
  const { rows: atsRows } = ids.length
    ? await query('SELECT id, posted_at, first_seen_at FROM jobs WHERE id = ANY($1::bigint[])', [[...new Set(twins.values())]])
    : { rows: [] };
  const atsById = new Map(atsRows.map((r) => [String(r.id), r]));
  const date = (r) => (r && (r.posted_at || r.first_seen_at) ? new Date(r.posted_at || r.first_seen_at).getTime() : null);
  let newer = 0, hides180 = 0;
  const sample = [];
  for (const c of candidates) {
    if (!twins.has(c.id)) continue;
    const a = atsById.get(String(twins.get(c.id)));
    const tw = date(c), at = date(a);
    if (tw !== null && at !== null && tw > at) newer += 1;
    if (tw !== null && at !== null && Date.now() - at > 180 * DAY && Date.now() - tw <= 180 * DAY) hides180 += 1;
    if (sample.length < 10) sample.push({ twin: c.id, ats_row: twins.get(c.id), twin_date: c.posted_at, ats_date: a && a.posted_at, url: c.url });
  }
  let retired = 0;
  if (APPLY && ids.length) {
    retired = (await query(
      `UPDATE jobs SET removed_at = NOW(), removed_reason = v.reason
         FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::text[]) AS reason) v
        WHERE jobs.id = v.id AND jobs.removed_at IS NULL`,
      [ids, ids.map((id) => `feed twin of #${twins.get(id)}`)]
    )).rowCount;
  }
  console.log({ apply: APPLY, candidates: candidates.length, twins: ids.length, twinDatedLater: newer, hidesPostingOver180Days: hides180, retired });
  console.log('sample:', sample);
  await closeDb();
})().catch((e) => { console.error(e.message); process.exit(1); });
