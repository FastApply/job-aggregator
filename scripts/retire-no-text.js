#!/usr/bin/env node
/**
 * Clear jobs without text out of search (src/tasks/retire-no-text.js says what is retired, what is
 * cleared for a re-fetch and what is only hidden). Run after migrations/0027. Re-runnable.
 *
 *   PG_STATEMENT_TIMEOUT=600000 DRY=1 node scripts/retire-no-text.js   # report only
 *   PG_STATEMENT_TIMEOUT=600000 node scripts/retire-no-text.js         # write
 *
 * PG_STATEMENT_TIMEOUT: the pool's 15s default (sized for the API) is too tight for the one
 * sequential candidate read. Writes go in CHUNKs (5,000), each after the search outbox is below
 * MAX_OUTBOX (40,000).
 */
const { query, closeDb } = require('../src/db/connection');
const { retireNoText } = require('../src/tasks/retire-no-text');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL (Postgres required)'); process.exit(1); }
  const t = await retireNoText(query, {
    dry: process.env.DRY === '1',
    chunk: parseInt(process.env.CHUNK || '5000', 10),
    maxOutbox: parseInt(process.env.MAX_OUTBOX || '40000', 10),
    pollMs: parseInt(process.env.POLL_MS || '20000', 10),
    log: (m) => process.stderr.write(`  ${m}\n`),
  });
  console.log({ dry: t.dry, candidates: t.candidates, retire: t.retire, clear: t.clear, hide: t.hide, retired: t.retired, cleared: t.cleared, hidden: t.hidden });
  console.table(Object.entries(t.perAts).map(([ats, n]) => ({ ats, ...n })).sort((a, b) => (b.retire + b.clear + b.hide) - (a.retire + a.clear + a.hide)));
  await closeDb();
})().catch((e) => { console.error(e.message); process.exit(1); });
