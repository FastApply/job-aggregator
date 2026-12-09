#!/usr/bin/env node
/**
 * Phase 2.3: write stored board-page facts to employers and empty board logos
 * (src/tasks/board-page-facts.js applyBoardPageFacts). Needs migration 0019 and facts from
 * scripts/board-page-facts.js.
 *
 *   ATS=careerplug node scripts/apply-board-page-facts.js            # dry run: counts
 *   ATS=careerplug APPLY=1 node scripts/apply-board-page-facts.js    # write
 *
 * Also clears employer websites that are a sign-in or utility host (retractNonEmployerDomains).
 *
 * Env: ATS (comma list; default all), APPLY, MAX_SHARE (3), MAX_COMPANY_OUTBOX (2000).
 */
const { Client } = require('pg');
const { applyBoardPageFacts, retractNonEmployerDomains } = require('../src/tasks/board-page-facts');
const { SUPPORTED } = require('../src/enrich/board-page');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'apply-board-page-facts' });
  await client.connect();
  await client.query('SET statement_timeout = 0');
  const retract = await retractNonEmployerDomains((sql, p) => client.query(sql, p), { apply: process.env.APPLY === '1' });
  console.log('non-employer websites', retract);
  const r = await applyBoardPageFacts((sql, p) => client.query(sql, p), {
    ats: process.env.ATS ? process.env.ATS.split(',') : SUPPORTED, apply: process.env.APPLY === '1',
    maxShare: parseInt(process.env.MAX_SHARE || '3', 10), maxCompanyOutbox: parseInt(process.env.MAX_COMPANY_OUTBOX || '2000', 10),
    log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`),
  });
  console.log(process.env.APPLY === '1' ? 'applied' : 'dry run', r);
  await client.end();
})().catch((e) => { console.error(e); process.exit(1); });
