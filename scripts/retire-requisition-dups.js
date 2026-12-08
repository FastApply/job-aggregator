#!/usr/bin/env node
/**
 * Retire the extra live rows of one Workday posting on one board (src/tasks/requisition-dups.js).
 *
 *   DATABASE_URL=... node scripts/retire-requisition-dups.js            # dry run: totals only
 *   DATABASE_URL=... APPLY=1 node scripts/retire-requisition-dups.js    # write, paced on the outbox
 *
 * Re-runnable: a second run finds nothing left. Env: APPLY, MAX_OUTBOX (40000), SAMPLES (10).
 */
const { Client } = require('pg');
const { retireRequisitionDups } = require('../src/tasks/requisition-dups');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'retire-requisition-dups' });
  await client.connect();
  await client.query('SET statement_timeout = 0');
  const apply = process.env.APPLY === '1';
  const t0 = Date.now();
  const totals = await retireRequisitionDups((sql, params) => client.query(sql, params), {
    apply, maxOutbox: parseInt(process.env.MAX_OUTBOX || '40000', 10),
    samples: parseInt(process.env.SAMPLES || '10', 10),
    log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`),
  });
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  console.log(`${apply ? 'retired' : 'dry run'} in ${Math.round((Date.now() - t0) / 60000)} min`);
  console.log(`  postings held more than once: ${n(totals.postings)}; rows to retire: ${n(totals.retire)}${apply ? `; retired: ${n(totals.retired)}` : ''}`);
  console.log(`  by kind: ${Object.entries(totals.kinds).map(([k, v]) => `${k} ${n(v)}`).join(', ')}`);
  console.log(`  kept rows taking text from a retired one: ${n(totals.text)}`);
  for (const s of totals.sample) console.log(`  e.g. board ${s.board} ${s.req}: keep ${s.keep}, retire ${s.retire.join(',')}`);
  await client.end();
})().catch((e) => { console.error(e); process.exit(1); });
