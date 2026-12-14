'use strict';
/**
 * One Workday posting, several live rows on the same board. The job link names the posting:
 * tenant (the board) + the requisition at the end of the job path (utils/feed-twins.js, Workday
 * parser). After the board merge (Phase 2.1) and the feed-twin pass (2.1b) these were left
 * (2026-12-08, live board):
 *
 *   - two feeds, no crawler row      40,136 extra rows  (sprout_ + aiapply_ for one J&J posting)
 *   - crawler + feed, id mismatch    32,076  (crawler keyed the list bullet R-107218, the link
 *                                             ends R-107218-1, so the twin rule's id lookup missed)
 *   - crawler row twice              13,318  (rows written under an older id scheme)
 *
 * One row stays: the crawler's row seen most recently (the one the crawl still writes), else
 * the freshest feed row. The others are retired with removed_reason "same posting as #<kept>";
 * nothing is deleted. A kept row without text takes the text of a retired one.
 */

/** Pure. rows: [{ id, crawler, seen, text }] of one posting. Returns { keep, retire, textFrom }. */
function planPosting(rows) {
  const t = (v) => (v ? new Date(v).getTime() : 0);
  const sorted = [...rows].sort((a, b) => (b.crawler === true) - (a.crawler === true)
    || t(b.seen) - t(a.seen) || a.id - b.id);
  const keep = sorted[0];
  const retire = sorted.slice(1).map((r) => r.id);
  const donor = !keep.text ? sorted.slice(1).find((r) => r.text) : null;
  return { keep: keep.id, retire, textFrom: donor ? donor.id : null };
}

// Live rows of Workday boards that share a board and the WHOLE job-link requisition (everything
// after the title: R26_01659-2, never just 01659-2), the `full` of the Workday parser in
// feed-twins.js. The board is the row's company, which after the merge is the tenant's main board.
const GROUPS_SQL = `
  SELECT j.company_id, r.rid,
         json_agg(json_build_object('id', j.id, 'crawler', j.external_id LIKE 'workday\\_%',
                                    'seen', j.last_seen_at, 'text', j.description IS NOT NULL)) AS rows
    FROM jobs j
    JOIN companies c ON c.id = j.company_id AND c.ats = 'workday'
    CROSS JOIN LATERAL (SELECT substring(split_part(j.url, '?', 1)
             from '/(?:job|details)/(?:[^?#]*/)?[^/_]*_([A-Za-z0-9][A-Za-z0-9_-]*?)/?$') AS rid) r
   WHERE j.removed_at IS NULL AND r.rid ~ '[0-9]'
   GROUP BY 1, 2
  HAVING count(*) > 1`;

async function waitForOutbox(q, { maxOutbox, pollMs, sleep, log }) {
  for (;;) {
    const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
    if (o.n < maxOutbox) return;
    log(`search outbox at ${o.n} (limit ${maxOutbox}), waiting`);
    await sleep(pollMs);
  }
}

/**
 * Plan (and with apply, run). q(sql, params) on one connection. Writes go in chunks of `chunk`
 * postings, each after the search outbox is below maxOutbox.
 */
async function retireRequisitionDups(q, { apply = false, chunk = 5000, maxOutbox = 40000, pollMs = 20000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, samples = 10 } = {}) {
  const { rows: groups } = await q(GROUPS_SQL);
  const totals = { postings: groups.length, retire: 0, text: 0, kinds: {}, retired: 0, sample: [] };
  const plans = groups.map((g) => {
    const p = planPosting(g.rows);
    const nc = g.rows.filter((r) => r.crawler).length;
    const kind = nc === 0 ? 'feeds only' : nc === 1 ? 'crawler + feed' : 'crawler twice';
    totals.kinds[kind] = (totals.kinds[kind] || 0) + p.retire.length;
    totals.retire += p.retire.length;
    if (p.textFrom) totals.text++;
    if (totals.sample.length < samples) totals.sample.push({ board: g.company_id, req: g.rid, ...p });
    return p;
  });
  if (!apply) return totals;
  for (let i = 0; i < plans.length; i += chunk) {
    const part = plans.slice(i, i + chunk);
    await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
    const withText = part.filter((p) => p.textFrom);
    if (withText.length) {
      // The hash travels with the text, so the kept row is enriched like its source.
      await q(`UPDATE jobs k SET description = d.description, description_sha1 = d.description_sha1
                 FROM unnest($1::bigint[], $2::bigint[]) AS v(id, src), jobs d
                WHERE k.id = v.id AND d.id = v.src AND k.description IS NULL`,
        [withText.map((p) => p.keep), withText.map((p) => p.textFrom)]);
    }
    const ids = [], reasons = [];
    for (const p of part) for (const id of p.retire) { ids.push(id); reasons.push(`same posting as #${p.keep}`); }
    const r = await q(`UPDATE jobs SET removed_at = now(), removed_reason = v.reason
                         FROM unnest($1::bigint[], $2::text[]) AS v(id, reason)
                        WHERE jobs.id = v.id AND jobs.removed_at IS NULL`, [ids, reasons]);
    totals.retired += r.rowCount;
    log(`${Math.min(i + chunk, plans.length)}/${plans.length} postings, ${totals.retired} rows retired`);
  }
  return totals;
}

module.exports = { planPosting, retireRequisitionDups, GROUPS_SQL };
