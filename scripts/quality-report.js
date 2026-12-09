#!/usr/bin/env node
/**
 * Compute today's data-quality metrics and (with --store) write them to quality_daily.
 *
 *   DATABASE_URL=... node scripts/quality-report.js            # print only
 *   DATABASE_URL=... node scripts/quality-report.js --store    # print and store for today
 *
 * The worker runs the same thing once a day when QUALITY_REPORT_HOUR is set (render-worker.js).
 */
const { Client } = require('pg');
const { computeMetrics, storeMetrics } = require('../src/tasks/quality-report');

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(1); }
const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(url);

(async () => {
  const client = new Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, application_name: 'quality-report' });
  await client.connect();
  try {
    await client.query('SET statement_timeout = 0');
    const q = (sql, params) => client.query(sql, params);
    const t0 = Date.now();
    const m = await computeMetrics(q);
    for (const [k, v] of Object.entries(m)) console.log(`${k.padEnd(28)} ${v.toLocaleString()}`);
    console.log(`(computed in ${Math.round((Date.now() - t0) / 1000)}s)`);
    if (process.argv.includes('--store')) console.log(`stored for ${await storeMetrics(q, m)}`);
  } finally {
    await client.end();
  }
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
