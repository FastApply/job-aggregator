#!/usr/bin/env node
/**
 * Give every board an employer (src/tasks/assign-employers.js). Needs migration 0017.
 *
 *   DATABASE_URL=... node scripts/assign-employers.js            # dry run: what a pass would do
 *   DATABASE_URL=... APPLY=1 node scripts/assign-employers.js    # write
 *
 * The worker runs the same pass hourly with EMPLOYERS_ASSIGN=1.
 */
const { Client } = require('pg');
const { assignEmployers } = require('../src/tasks/assign-employers');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'assign-employers' });
  await client.connect();
  await client.query('SET statement_timeout = 0');
  const { rows: [t] } = await client.query("SELECT to_regclass('employers') IS NOT NULL AS ok");
  const apply = process.env.APPLY === '1';
  if (!t.ok && apply) { console.error('employers table missing: apply migration 0017 first'); process.exit(1); }
  // A dry run plans before 0017 exists: no employers yet.
  const q = t.ok ? (sql, p) => client.query(sql, p)
    : (sql, p) => (/FROM employers/.test(sql) ? { rows: [] }
      : client.query(sql.replace('employer_id,', 'NULL::int AS employer_id,'), p));
  const t0 = Date.now();
  const r = await assignEmployers(q, { apply, log: console.log });
  console.log({ ...r, seconds: Math.round((Date.now() - t0) / 1000) });
  await client.end();
})().catch((e) => { console.error(e); process.exit(1); });
