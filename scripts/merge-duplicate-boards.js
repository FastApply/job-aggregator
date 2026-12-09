#!/usr/bin/env node
/**
 * Phase 2.1: merge company rows that are the same board, so each posting is one live job.
 * The rules are in src/tasks/board-merge.js. APPLY requires migration 0015 (companies.canonical_id
 * and the redirecting posting_key trigger) and the code that reads it deployed first; a dry run
 * works without it.
 *
 *   DATABASE_URL=... node scripts/merge-duplicate-boards.js            # dry run: plan and totals
 *   DATABASE_URL=... APPLY=1 node scripts/merge-duplicate-boards.js    # write, paced on the outbox
 *
 * The dry run plans with today's slugs; the run repairs Workday slugs first, so its Workday totals
 * can be slightly higher. Safe to stop and rerun: a merged group is skipped, a half-done one is
 * replanned from the current state, and nothing is deleted (copies get removed_reason
 * 'duplicate_board').
 *
 * Env: APPLY, MAX_OUTBOX (40000), POLL_MS (20000), SAMPLES (10), ONLY (ats:slug,... : only these
 * hand-checked groups, merged even when the slug is generic; the Workday slug repair is skipped).
 *
 *   ONLY=workday:us,icims:careers,recruitee:job APPLY=1 node scripts/merge-duplicate-boards.js
 */
const { Client } = require('pg');
const { mergeDuplicateBoards } = require('../src/tasks/board-merge');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'merge-duplicate-boards' });
  await client.connect();
  await client.query('SET statement_timeout = 0');
  const { rows: [col] } = await client.query(`SELECT count(*)::int AS n FROM information_schema.columns
                                                WHERE table_name = 'companies' AND column_name = 'canonical_id'`);
  const apply = process.env.APPLY === '1';
  // A dry run can plan before migration 0015 exists (every board then counts as unmerged).
  if (!col.n && apply) { console.error('companies.canonical_id is missing: apply migration 0015 first'); process.exit(1); }
  let stop = false;
  process.on('SIGINT', () => { console.log('stopping after the current group'); stop = true; });
  const t0 = Date.now();
  const totals = await mergeDuplicateBoards((sql, params) => client.query(sql, params), {
    apply, hasCanonical: col.n > 0, only: process.env.ONLY ? process.env.ONLY.split(',').map((x) => x.trim()).filter(Boolean) : null, samples: parseInt(process.env.SAMPLES || '10', 10), shouldStop: () => stop,
    log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`),
  });
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  console.log(`${apply ? 'merged' : 'dry run'} in ${Math.round((Date.now() - t0) / 60000)} min`);
  console.log(`  workday slugs ${apply ? 'repaired' : 'to repair'}: ${n(totals.workdaySlugsRepaired)}`);
  console.log(`  groups sharing (ats, slug): ${n(totals.groups)}; merged: ${n(totals.merged)}; skipped: ${JSON.stringify(totals.skipped)}`);
  console.log(`  boards joined to a main board: ${n(totals.boardsJoined)}; set to 'merged' (no longer crawled): ${n(totals.boardsDeactivated)}`);
  console.log(`  jobs: retire ${n(totals.retire)}, move ${n(totals.move)}, revive ${n(totals.revive)}, refresh ${n(totals.refresh)}`);
  const top = Object.entries(totals.retireByAts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  console.log(`  retired by platform: ${top.map(([a, v]) => `${a} ${n(v)}`).join(', ')}`);
  if (totals.conflicts) console.log(`  groups left for a rerun (concurrent crawl): ${n(totals.conflicts)}`);
  if (totals.stopped) console.log('  stopped early');
  for (const s of totals.sample) console.log(`  e.g. ${s.ats}:${s.slug} main ${s.main} <- ${s.join.join(',')} (merged ${s.deactivate.length}): retire ${s.retire}, move ${s.move}, revive ${s.revive}`);
  await client.end();
})().catch((e) => { console.error(e); process.exit(1); });
