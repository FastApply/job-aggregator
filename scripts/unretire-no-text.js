#!/usr/bin/env node
/**
 * Put back jobs the description backfill retired on a misread fetch (src/tasks/retire-no-text.js,
 * unretireNoText). They return to waiting for text, out of search, and the backfill fetches them
 * again. Re-runnable.
 *
 *   SINCE=2026-12-11T14:00:00Z DRY=1 node scripts/unretire-no-text.js taleo smartrecruiters oracle:hcbt.
 *   SINCE=2026-12-11T14:00:00Z node scripts/unretire-no-text.js taleo smartrecruiters oracle:hcbt.
 *
 * Each argument is a platform, or platform:slug-prefix (Oracle's tenant). PG_STATEMENT_TIMEOUT
 * should allow the one sequential read (600000). Writes go in CHUNKs (5,000), each after the search
 * outbox is below MAX_OUTBOX (40,000).
 */
const { query, closeDb } = require('../src/db/connection');
const { unretireNoText } = require('../src/tasks/retire-no-text');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL (Postgres required)'); process.exit(1); }
  const selectors = process.argv.slice(2).map((a) => {
    const [ats, slugPrefix] = a.split(':');
    return { ats: ats.toLowerCase(), slugPrefix: slugPrefix || null };
  });
  if (!process.env.SINCE || !selectors.length) { console.error('Usage: SINCE=<timestamp> node scripts/unretire-no-text.js <ats>[:<slug-prefix>] ...'); process.exit(1); }
  const t = await unretireNoText(query, {
    since: process.env.SINCE,
    selectors,
    dry: process.env.DRY === '1',
    chunk: parseInt(process.env.CHUNK || '5000', 10),
    maxOutbox: parseInt(process.env.MAX_OUTBOX || '40000', 10),
    pollMs: parseInt(process.env.POLL_MS || '20000', 10),
    log: (m) => process.stderr.write(`  ${m}\n`),
  });
  console.log(t);
  await closeDb();
})().catch((e) => { console.error(e.message); process.exit(1); });
