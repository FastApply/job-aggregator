#!/usr/bin/env node
/**
 * Rebuild ALBERTA_FACILITY_TOWNS (src/utils/taleo-regions.js) from the Alberta employers' own career
 * sites, saved as HTML.
 *
 *   node scripts/build-alberta-facility-towns.js page1.html page2.html ...
 *
 * Save the pages with plain GETs (no sign-in, no search): the home, latest-jobs and hot-jobs pages and
 * every URL in /sitemap-seo of careers.albertahealthservices.ca, careers.covenanthealth.ca and
 * aa340.referrals.selectminds.com (plus /primarycarealberta and /recoveryalberta). Each listed job
 * shows "<zone>, <town>, <facility>" beside its Taleo requisition number. A facility listed under two
 * towns is reported and left out. Prints the merged table (the committed one plus what the pages add)
 * as the object literal to paste.
 */
const fs = require('fs');
const { ALBERTA_FACILITY_TOWNS, selectMindsFacilityTowns } = require('../src/utils/taleo-regions');

function build(htmls, known = ALBERTA_FACILITY_TOWNS) {
  const towns = new Map(Object.entries(known).map(([f, t]) => [f, new Set([t])]));
  let jobs = 0;
  for (const html of htmls) {
    for (const { facility, town } of selectMindsFacilityTowns(html)) {
      jobs++;
      if (!towns.has(facility)) towns.set(facility, new Set());
      towns.get(facility).add(town);
    }
  }
  const table = {};
  const conflicts = [];
  for (const [facility, set] of [...towns].sort(([a], [b]) => a.localeCompare(b))) {
    if (set.size === 1) table[facility] = [...set][0];
    else conflicts.push(`${facility}: ${[...set].join(' / ')}`);
  }
  return { table, conflicts, jobs };
}

if (require.main === module) {
  const files = process.argv.slice(2);
  if (!files.length) { console.error('usage: build-alberta-facility-towns.js <saved page.html> ...'); process.exit(2); }
  const { table, conflicts, jobs } = build(files.map((f) => fs.readFileSync(f, 'utf8')));
  console.error(`${jobs} jobs read, ${Object.keys(table).length} facilities, ${conflicts.length} left out`);
  for (const c of conflicts) console.error(`  two towns: ${c}`);
  console.log(JSON.stringify(table, null, 2));
}

module.exports = { build };
