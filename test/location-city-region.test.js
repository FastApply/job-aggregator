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

test('the database fallback reads City, Region the same way', () => {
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
  const { needsResend } = require('../scripts/requeue-or-word');
  assert.equal(needsResend({ location: 'New York, NY or San Carlos, CA' }), true);
  assert.equal(needsResend({ location: 'Portland, OR' }), false);
  assert.equal(needsResend({ location: 'Austin, TX' }), false);
  assert.equal(needsResend({ location: null }), false);
});
