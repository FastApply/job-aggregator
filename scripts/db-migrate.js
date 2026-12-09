#!/usr/bin/env node
/**
 * Apply versioned migrations (migrations/NNNN_*.sql). See src/db/migrations.js for the rules.
 *
 *   DATABASE_URL=... node scripts/db-migrate.js status        # what is applied, what is pending
 *   DATABASE_URL=... node scripts/db-migrate.js up --dry-run  # list what would run
 *   DATABASE_URL=... node scripts/db-migrate.js up --yes      # apply (required for a non-local DB)
 *
 * Run it BEFORE deploying code that needs the change, and never from a service's boot: an index
 * build belongs at a moment someone chose, not whenever a container restarts.
 */
const { Client } = require('pg');
const { load, plan, applied, migrateUp } = require('../src/db/migrations');

const [cmd = 'status', ...flags] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(1); }

function target(u) {
  try { const x = new URL(u); return `${x.hostname}:${x.port || 5432}${x.pathname}`; } catch { return '(unparseable URL)'; }
}
const isLocal = (u) => { try { return ['localhost', '127.0.0.1', '::1'].includes(new URL(u).hostname) && !/:15432$/.test(new URL(u).host); } catch { return false; } };

(async () => {
  const ssl = /sslmode=disable/.test(url) || isLocal(url) ? false : { rejectUnauthorized: false };
  const client = new Client({ connectionString: url, ssl, application_name: 'db-migrate' });
  await client.connect();
  console.log(`database: ${target(url)}`);
  try {
    if (cmd === 'status') {
      const rows = await applied(client);
      const p = plan(load(), rows);
      for (const r of rows) console.log(`  applied  ${r.version}  ${r.name}  ${r.applied_at.toISOString()}`);
      for (const m of p.pending) console.log(`  PENDING  ${m.version}  ${m.name}${m.noTransaction ? '  (no transaction)' : ''}`);
      for (const m of p.changed) console.log(`  EDITED   ${m.version}  ${m.name}  <- checksum differs from what was applied`);
      if (!rows.length && !p.pending.length) console.log('  (no migrations)');
      return;
    }
    if (cmd !== 'up') { console.error(`unknown command ${cmd}; use status | up`); process.exitCode = 1; return; }
    const dryRun = flags.includes('--dry-run');
    if (!dryRun && !isLocal(url) && !flags.includes('--yes')) {
      console.error('refusing to apply to a non-local database without --yes'); process.exitCode = 1; return;
    }
    const done = await migrateUp(client, { dryRun, log: (s) => console.log(s) });
    if (!done.length) console.log('nothing pending');
    else if (dryRun) for (const m of done) console.log(`would apply ${m.file}${m.noTransaction ? ' (no transaction)' : ''}`);
    else console.log(`applied ${done.length} migration(s)`);
  } catch (err) {
    console.error(`FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();
