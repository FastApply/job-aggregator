#!/usr/bin/env node
/**
 * One-off (2026-12-08): bring back the Workday rows retired as "feed twin of #<id>" on a match of
 * the requisition's last segment only, where the whole requisition and the title both differ.
 *
 * The first Workday parser (#174) keyed on the text after the last underscore, so a feed row for
 * ..._1207303 was retired as a twin of the crawler row whose link is ..._1207303-2 ("ASIC
 * Front-end verification engineer" vs "FPGA Development Engineer"): possibly a different posting.
 * Of 113,068 Workday twins, 6,071 had a different whole requisition; the 604 with a different
 * title too come back. The 5,467 with the same title stay retired (one opening reposted).
 *
 *   DATABASE_URL=... node scripts/revive-workday-tail-twins.js          # count only
 *   DATABASE_URL=... APPLY=1 node scripts/revive-workday-tail-twins.js  # revive
 */
const { Client } = require('pg');

const FULL = `'/[^/_]*_([A-Za-z0-9][A-Za-z0-9_-]*?)/?$'`;
const PICK_SQL = `
  SELECT f.id FROM jobs f
    JOIN jobs a ON a.id = substring(f.removed_reason from 'feed twin of #(\\d+)')::bigint
   WHERE f.removed_reason LIKE 'feed twin of #%' AND f.ats = 'workday'
     AND f.removed_at > '2026-12-08'::date
     AND lower(substring(split_part(f.url, '?', 1) from ${FULL}))
         IS DISTINCT FROM lower(substring(split_part(a.url, '?', 1) from ${FULL}))
     AND lower(coalesce(f.title, '')) <> lower(coalesce(a.title, ''))`;

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false },
    application_name: 'revive-workday-tail-twins' });
  await c.connect();
  await c.query('SET statement_timeout = 0');
  const { rows } = await c.query(PICK_SQL);
  console.log(`rows to revive: ${rows.length}`);
  if (process.env.APPLY === '1' && rows.length) {
    const r = await c.query(`UPDATE jobs SET removed_at = NULL, removed_reason = NULL, absent_syncs = 0
                              WHERE id = ANY($1::bigint[]) AND removed_reason LIKE 'feed twin of #%'`,
      [rows.map((x) => x.id)]);
    console.log(`revived: ${r.rowCount}`);
  }
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
