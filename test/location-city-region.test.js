'use strict';
/**
 * "City, Region" is one place: the city AND the region.
 *
 * It was read as two places, so "Portland, Oregon" returned every Oregon job, and Oregon's code
 * `or` matched the ordinary word in "New York, NY or San Carlos, CA". "Tbilisi, Georgia" returned
 * all of Georgia the country and all of Georgia the US state.
 *
 * A posting that names only the city ("Portland") is still shown.
 *
 * These tests ask the real question — does this posting match this search — by evaluating the
 * filter buildFilter writes against the fields the indexer writes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFilter } = require('../src/db/repositories/jobs-search');
const { countriesFromLocation, locationTokens } = require('../src/utils/location-countries');
const { matchesFilter } = require('./support/match-filter');

const found = (search, posting) => matchesFilter(buildFilter({ location: search }).filter, {
  location_tokens: locationTokens(posting),
  location_countries: countriesFromLocation(posting),
});

function expectSearch(search, { shows = [], hides = [] }) {
  for (const posting of shows) assert.equal(found(search, posting), true, `"${search}" should show "${posting}"`);
  for (const posting of hides) assert.equal(found(search, posting), false, `"${search}" should hide "${posting}"`);
}

test('Portland, Oregon is Portland in Oregon', () => {
  expectSearch('Portland, Oregon', {
    shows: ['Portland, OR', 'Portland, Oregon, United States', 'Portland'],
    hides: ['New York, NY or San Carlos, CA', 'San Carlos, CA or Remote', 'Eugene, OR', 'Portland, ME'],
  });
});

test('the state code works the same as the state name', () => {
  expectSearch('Portland, OR', {
    shows: ['Portland, OR', 'Portland, Oregon', 'Portland'],
    hides: ['New York, NY or San Carlos, CA', 'Eugene, OR', 'Portland, ME'],
  });
});

test('Tbilisi, Georgia is Tbilisi, not all of either Georgia', () => {
  expectSearch('Tbilisi, Georgia', {
    shows: ['Tbilisi, Georgia', 'Tbilisi'],
    hides: ['Batumi, Georgia', 'Atlanta, GA', 'Savannah, Georgia, United States'],
  });
});

test('Atlanta, Georgia is Atlanta in Georgia', () => {
  expectSearch('Atlanta, Georgia', {
    shows: ['Atlanta, GA', 'Atlanta, Georgia', 'Atlanta'],
    hides: ['Tbilisi, Georgia', 'Savannah, GA'],
  });
});

test('Georgia, United States stays the US state, not the country', () => {
  expectSearch('Georgia, United States', {
    shows: ['Atlanta, GA', 'Savannah, Georgia, United States'],
    hides: ['Tbilisi, Georgia', 'Portland, OR'],
  });
});

test('a province is narrowed the same way', () => {
  expectSearch('London, Ontario', {
    shows: ['London, ON', 'London, Ontario, Canada', 'London'],
    hides: ['Toronto, ON', 'London, United Kingdom'],
  });
});

test('a city, its state and its country together', () => {
  expectSearch('Portland, Oregon, United States', {
    shows: ['Portland, OR'],
    hides: ['Eugene, OR', 'Portland, ME', 'New York, NY or San Carlos, CA'],
  });
});

test('a city on its own is still every place of that name', () => {
  expectSearch('Portland', {
    shows: ['Portland, OR', 'Portland, ME', 'Portland'],
    hides: ['Eugene, OR'],
  });
});

test('two states, or a state named after its city, are not narrowed', () => {
  expectSearch('California, Texas', { shows: ['Austin, TX', 'San Francisco, CA'] });
  expectSearch('New York, NY', { shows: ['Brooklyn, NY', 'New York, NY'] });
});

test('a multi-word city whose name holds a state code keeps its bare postings', () => {
  expectSearch('La Jolla, California', { shows: ['La Jolla', 'La Jolla, CA'], hides: ['San Diego, CA'] });
});

// ---- The database fallback (jobs.js), run for real against an in-memory table ----------------

let sqliteMissing = false;
try { require('better-sqlite3'); } catch { sqliteMissing = 'better-sqlite3 is not installed'; }

function databaseFinds(search, postings) {
  const Database = require('better-sqlite3');
  const { _buildFilters } = require('../src/db/repositories/jobs');
  const { clauses, params } = _buildFilters({ location: search });
  const where = clauses.filter((c) => c.includes('j.location')).join(' AND ').replace(/ILIKE/g, 'LIKE');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE jobs (location TEXT)');
  for (const posting of postings) db.prepare('INSERT INTO jobs VALUES (?)').run(posting);
  return db.prepare(`SELECT location FROM jobs j WHERE ${where}`).all(...params).map((r) => r.location);
}

test('the database fallback reads City, Region the same way', { skip: sqliteMissing }, () => {
  const postings = ['Portland, OR', 'Portland, Oregon', 'Portland', 'Portland, United States',
    'Portland, ME', 'Eugene, OR', 'New York, NY or San Carlos, CA'];
  assert.deepEqual(databaseFinds('Portland, Oregon', postings),
    ['Portland, OR', 'Portland, Oregon', 'Portland', 'Portland, United States']);
});

// ---- The word "or" is not Oregon -------------------------------------------------------------

test('the word "or" in a posting is not indexed as Oregon', () => {
  for (const posting of ['New York, NY or San Carlos, CA', 'Austin or Remote', 'Remote, or hybrid in Boston']) {
    assert.equal(locationTokens(posting).includes('or'), false, posting);
  }
  for (const posting of ['Portland, OR', 'Portland, Or', 'Portland, or 97201', 'US-OR-Portland', 'Bend OR']) {
    assert.equal(locationTokens(posting).includes('or'), true, posting);
  }
});

test('the re-index script picks only the postings whose tokens change', () => {
  const { needsResend } = require('../scripts/requeue-word-codes');
  assert.equal(needsResend({ location: 'New York, NY or San Carlos, CA' }), true);
  assert.equal(needsResend({ location: 'Portland, OR' }), false);
  assert.equal(needsResend({ location: 'Austin, TX' }), false);
  assert.equal(needsResend({ location: null }), false);
});

// ---- Real postings carry work modes, codes without a country, and shared codes ----------------

test('a work mode beside the city or its state code does not hide the posting', () => {
  expectSearch('Portland, Oregon', {
    shows: ['Portland, OR (Hybrid)', 'Portland, OR - Remote', 'Portland, OR, Remote', 'Portland OR',
      'OR - Portland', 'Portland (On-site)', 'Portland - On-site', 'Portland (Remote in US)',
      'Portland Or, United States'],
  });
  expectSearch('London, Ontario', { shows: ['London, ON (Hybrid)', 'London, ON - Remote'] });
});

test('a state code another country also uses keeps that city', () => {
  expectSearch('Chennai, TN', { shows: ['Chennai, India', 'Chennai, TN, IN', 'Chennai'] });
  expectSearch('Bhubaneswar, OR', { shows: ['Bhubaneswar, India'] });
});

test('Washington, DC is not Washington state', () => {
  for (const search of ['Washington, DC', 'Washington, District of Columbia']) {
    expectSearch(search, {
      shows: ['Washington, DC', 'Washington, District of Columbia, United States'],
      hides: ['Seattle, WA', 'Seattle, Washington', 'Spokane, Washington, United States'],
    });
  }
});

test('a state named inside the city, or inside another state, does not count', () => {
  expectSearch('Kansas City, Kansas', {
    shows: ['Kansas City, KS', 'Kansas City, Kansas'],
    hides: ['Kansas City, MO', 'Kansas City, Missouri'],
  });
  expectSearch('Charleston, Virginia', { hides: ['Charleston, West Virginia', 'Charleston, WV'] });
});

test('naming the country keeps a posting that names only the city', { skip: sqliteMissing }, () => {
  expectSearch('Portland, Oregon, United States', { shows: ['Portland', 'Portland, OR'] });
  assert.deepEqual(
    databaseFinds('Portland, Oregon, United States', ['Portland, OR', 'Portland, Oregon', 'Portland', 'Portland, ME']),
    ['Portland, OR', 'Portland, Oregon', 'Portland']);
});

test('a remote search widens to the country of the city and its region, not of each word', () => {
  const widened = (location, extra = {}) => {
    const { filter } = buildFilter({ location, remote: 'true', ...extra });
    return { filter, remote: filter.includes('remote_worldwide') };
  };
  assert.equal(widened('London, Ontario').remote, true);
  assert.equal(widened('Portland, Oregon').remote, true);
  const tbilisi = widened('Tbilisi, Georgia', {
    _placeCountries: { 'tbilisi, georgia': ['ge'], georgia: ['us'] },
  });
  assert.equal(tbilisi.remote, true);
  assert.ok(!/OR location_countries = "us" OR remote_worldwide/.test(tbilisi.filter));
  assert.match(tbilisi.filter, /location_countries = "ge" OR remote_worldwide/);
});

test('the words "on" and "in" are not indexed as Ontario and Indiana', () => {
  for (const posting of ['Portland (On-site)', 'ON-SITE, Portland', 'Remote in US']) {
    const tokens = locationTokens(posting);
    assert.equal(tokens.includes('on') || tokens.includes('in'), false, posting);
  }
  assert.equal(locationTokens('London, ON').includes('on'), true);
  assert.equal(locationTokens('Portland, IN').includes('in'), true);
  const { needsResend } = require('../scripts/requeue-word-codes');
  assert.equal(needsResend({ location: 'Portland (On-site)' }), true);
  assert.equal(needsResend({ location: 'Remote in US' }), true);
  assert.equal(needsResend({ location: 'London, ON' }), false);
});

// ---- Montana, Victoria, two places in one string, and everyday words ---------------------------

test('Montana and Victoria are read like any other state', () => {
  expectSearch('Billings, MT', { shows: ['Billings, MT', 'Billings'], hides: ['Missoula, MT'] });
  expectSearch('Melbourne, Victoria', { shows: ['Melbourne, VIC', 'Melbourne'], hides: ['Geelong, VIC'] });
  expectSearch('Helena, Alabama', { hides: ['Helena, MT', 'Helena, Montana'] });
  expectSearch('Victoria, BC', { shows: ['Victoria, BC'], hides: ['Vancouver, BC'] });
  expectSearch('Montana, Idaho', { shows: ['Boise, ID', 'Helena, Montana'] });
});

test('two places typed as one string are still both searched', () => {
  expectSearch('Fort Wayne, Angola', { shows: ['Fort Wayne, IN', 'Angola, IN'] });
  expectSearch('On-site, California', { shows: ['San Diego, CA'] });
});

test('everyday words are not read as another state', () => {
  expectSearch('Montreal, Quebec', { shows: ['Montreal - Plateau de Mont-Royal', 'Montreal'] });
  expectSearch('Portland, Oregon', { shows: ['Portland (ON-Site)'] });
});

test('a word written as a code keeps its code', () => {
  for (const posting of ['Portland Or - Remote', 'Salem Or (Hybrid)', 'us-or-portland']) {
    assert.equal(locationTokens(posting).includes('or'), true, posting);
  }
  assert.equal(locationTokens('toronto on').includes('on'), true);
});

test('a remote search for a small city still widens to its state\'s country', () => {
  const { filter } = buildFilter({ location: 'Alpharetta, Georgia', remote: 'true' });
  assert.match(filter, /location_countries = "us" OR remote_worldwide/);
});

test('the database fallback keeps the spellings that name no other state', { skip: sqliteMissing }, () => {
  const postings = ['Portland, US', 'Portland, USA', 'Portland (Hybrid)', 'Portland - Remote', 'Portland, ME'];
  assert.deepEqual(databaseFinds('Portland, Oregon', postings), postings.slice(0, 4));
  assert.deepEqual(databaseFinds('Washington, DC', ['Washington, D.C.', 'Seattle, WA']), ['Washington, D.C.']);
});

// ---- Real address shapes ------------------------------------------------------------------------

test('hyphenated work modes are not Indiana or Ontario', () => {
  expectSearch('Portland, Oregon', {
    shows: ['Portland (In-Person)', 'Portland (In-Office)', 'Portland - In-Office', 'Portland (On-Campus)',
      'Portland (On-Prem)', 'Portland (ON PREMISES)', 'Portland (On - Site)'],
  });
});

test('a city of several words is found in the dashed and unpunctuated forms', () => {
  expectSearch('San Francisco, CA', {
    shows: ['US-CA-San Francisco', 'USA-CA-San Francisco-Market St', 'San Francisco CA'],
    hides: ['US-CA-San Diego', 'South San Jose, CA'],
  });
});

test('other names for a city still find it', () => {
  expectSearch('NYC, NY', { shows: ['New York, NY'] });
  expectSearch('New York City, NY', { shows: ['New York, NY'] });
});

test('lowercase usa-in keeps Indiana', () => {
  assert.equal(locationTokens('usa-in-indianapolis').includes('in'), true);
});

test('the database fallback finds a city whose name holds its state', { skip: sqliteMissing }, () => {
  for (const place of ['Oklahoma City, Oklahoma', 'Virginia Beach, Virginia', 'Kansas City, Kansas']) {
    assert.deepEqual(databaseFinds(place, [place]), [place]);
  }
});

// ---- A code with one capital, before a postcode or other punctuation -----------------------------

test('a state code written with one capital or none keeps its code before a postcode or ";"', () => {
  const written = [
    ['Toronto, On M5V 2T6', 'on'], ['Ottawa, On K1A 0B1', 'on'], ['toronto, on m5v 2t6', 'on'],
    ['Portland, Or; Seattle, Wa', 'or'], ['portland or 97201', 'or'], ['(Portland, Or)', 'or'],
  ];
  for (const [posting, code] of written) {
    assert.equal(locationTokens(posting).includes(code), true, posting);
  }
  expectSearch('Toronto, Ontario', { shows: ['Toronto, On M5V 2T6'] });
  expectSearch('Oregon', { shows: ['Portland, Or; Seattle, Wa'] });
});

test('a city holding a SQL wildcard matches nothing in the database fallback', { skip: sqliteMissing }, () => {
  for (const city of ['%', 'Port%', 'P_rtland']) {
    assert.deepEqual(databaseFinds(`${city}, Oregon`, ['Portland, OR', 'Austin, TX']), [], city);
  }
});
