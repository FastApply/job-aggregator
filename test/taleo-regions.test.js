'use strict';
// One-region Taleo employers (src/utils/taleo-regions.js), from real pages saved 2026-12-16. Alberta
// Health Services was 122 of the newest 200 live Taleo rows and its pages name only a facility, so no
// AHS posting matched a search (every First Apply search sends a location).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const tp = require('../src/utils/taleo-page');
const regions = require('../src/utils/taleo-regions');
const { build } = require('../scripts/build-alberta-facility-towns');
const { countriesFromLocation, locationTokens } = require('../src/utils/location-countries');

const FIX = path.join(__dirname, 'fixtures');
const page = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const placeOf = (name, jobId, tenant) => regions.placeWithRegion(tp.parseTaleoDetail(page(name), jobId).location, tenant);

test('the facility-town table is exactly what the employers\' own career sites list', () => {
  const dir = path.join(FIX, 'alberta-career-sites');
  const pages = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  const { table, conflicts, jobs } = build(pages, {});
  assert.ok(jobs >= 50, `${jobs} jobs`);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(table, Object.fromEntries(Object.entries(regions.ALBERTA_FACILITY_TOWNS).sort(([a], [b]) => a.localeCompare(b))));
});

test('AHS: a listed facility gets its town and the province; Edmonton and Canada searches read it', () => {
  const loc = placeOf('taleo-job-alberta.html', 'ALB00596099', 'albertahs');
  assert.equal(loc, 'Royal Alexandra Hospital, Edmonton, Alberta, Canada');
  assert.deepEqual(countriesFromLocation(loc), ['ca']);
  assert.ok(locationTokens(loc).includes('edmonton'));
});

test('AHS: a facility the sites do not list keeps its name and gets the province, no invented town', () => {
  const loc = placeOf('taleo-job-alberta-barrhead.html', 'ALB00596344', 'albertahs');
  assert.equal(loc, 'Barrhead Continuing Care, Alberta, Canada');
  assert.deepEqual(countriesFromLocation(loc), ['ca']);
});

test('Covenant Health (same tenant) and Primary Care Alberta (aa340)', () => {
  assert.equal(placeOf('taleo-job-covenant.html', 'COV00060481', 'albertahs'), 'Misericordia Community Hosp, Edmonton, Alberta, Canada');
  assert.equal(placeOf('taleo-job-primary-care-alberta.html', 'PRI00002572', 'aa340'), 'Chestermere Community Health, Alberta, Canada');
});

test('a page with no place at all gets the region alone; "Location Negotiable" is no place', () => {
  assert.equal(regions.placeWithRegion(null, 'albertahs'), 'Alberta, Canada');
  const nsw = tp.parseSelectMindsPage(page('selectminds-job-nswhealth.html'));
  assert.equal(nsw.location, 'Location Negotiable');
  assert.equal(regions.placeWithRegion(nsw.location, 'healthnswgov'), 'New South Wales, Australia');
});

test('a place that already names its country is kept as written; a town alone gets the state', () => {
  const ha = tp.parseTaleoDetail(page('taleo-job-hospital-authority.html'), 'HKIC261231').location;
  assert.equal(regions.placeWithRegion(ha, 'ha'), ha);
  assert.deepEqual(countriesFromLocation(ha), ['hk']);
  assert.equal(placeOf('taleo-job-montana.html', '26143058', 'mtstatejobs'), 'Libby, Montana, United States');
});

test('an employer not in the table is never given a region', () => {
  assert.equal(regions.placeWithRegion(null, 'cognizant'), null);
  assert.equal(regions.placeWithRegion('Doha', 'aa115'), 'Doha');
  assert.equal(placeOf('taleo-job-stonybrook.html', '2604212', 'stonybrooku'), 'Stony Brook, NY, United States');
});

test('fetchJobDetail completes the place for a one-region tenant', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async () => new Response(page('taleo-job-alberta.html'), { status: 200 });
  const { fetchJobDetail } = require('../src/adapters/taleo');
  const d = await fetchJobDetail('albertahs', 'AHS_External_Career_Site', 'ALB00596099');
  assert.equal(d.location, 'Royal Alexandra Hospital, Edmonton, Alberta, Canada');
});
