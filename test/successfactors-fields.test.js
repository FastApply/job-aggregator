'use strict';
// SuccessFactors place and posting date, read from real career-site pages and a real feed saved
// 2026-12-16. On that day 35 of the newest 200 SuccessFactors rows had no location and 15 no posting
// date; 25 of the 35 had their place on the page in itemprop="streetAddress".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sf = require('../src/adapters/successfactors');
const { countriesFromLocation } = require('../src/utils/location-countries');

const page = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const day = (iso) => (iso ? iso.slice(0, 10) : iso);

test('Far East Organization: the place is in streetAddress ("SG")', () => {
  const d = sf.parseDetailPage(page('sf-job-fareast.html'));
  assert.equal(d.title, 'Assistant Manager, Treasury');
  assert.equal(d.location, 'Singapore');
  assert.deepEqual(countriesFromLocation(d.location), ['sg']);
  assert.equal(day(d.posted_at), '2026-12-16');
});

test('Janus Henderson: "Budapest, HU, 1133" in streetAddress is Budapest, Hungary', () => {
  const d = sf.parseDetailPage(page('sf-job-janushenderson.html'));
  assert.equal(d.location, 'Budapest, Hungary');
  assert.deepEqual(countriesFromLocation(d.location), ['hu']);
});

test('Farmacias San Pablo: no microdata; the place line and the "Fecha:" line are read', () => {
  const d = sf.parseDetailPage(page('sf-job-farmacias.html'));
  assert.equal(d.location, 'Cuajimalpa de Morelos, DISTRITO FEDERAL, Mexico');
  assert.deepEqual(countriesFromLocation(d.location), ['mx']);
  assert.equal(day(d.posted_at), '2026-12-15');
});

test('UK Münster: the posting date from its labelled layout token; the town from the URL', () => {
  const d = sf.parseDetailPage(page('sf-job-ukmuenster.html'));
  assert.equal(day(d.posted_at), '2026-12-16');
  assert.equal(d.location, null);
  const url = 'https://jobs-sf.ukmuenster.de/job/M%C3%BCnster-Assistenzarzt-%28gn%29-Nuklearmedizin-NW-48149/1466631833/';
  assert.equal(sf.locationFallback(d.description, url, d.title), 'Münster');
});

test('LG: the URL names the place before the title, which is followed by a region code', () => {
  const d = sf.parseDetailPage(page('sf-job-lg.html'));
  const url = 'https://recruit.lg.com/LGGroup/job/Petaling-Jaya-Order-Desk%2C-Assistant-Manager-Sela/4748850/';
  assert.equal(sf.locationFallback(d.description, url, d.title), 'Petaling Jaya');
});

test('placeFromAddressLine: country codes, postcodes, and US states left as states', () => {
  assert.equal(sf.placeFromAddressLine('Singapore, SG, 638382'), 'Singapore');
  assert.equal(sf.placeFromAddressLine('Eschenbach, DE, 92676'), 'Eschenbach, Germany');
  assert.equal(sf.placeFromAddressLine('AR'), 'Argentina');
  assert.equal(sf.placeFromAddressLine('Eindhoven, NL, 5692 DC'), 'Eindhoven, Netherlands');
  assert.equal(sf.placeFromAddressLine('San Diego, CA, US'), 'San Diego, CA, United States');
  assert.equal(sf.placeFromAddressLine('Columbus, IN, US'), 'Columbus, IN, United States');
  assert.equal(sf.placeFromAddressLine('Wilmington, DE, US, 19801'), 'Wilmington, DE, United States');
  assert.equal(sf.placeFromAddressLine('Toronto, ON, CA'), 'Toronto, ON, Canada');
});

test('feed: a g:location whose postcode hid its country is rewritten; one that reads is kept', () => {
  const jobs = sf.parseRss(page('sf-feed-kerry.xml'));
  const by = Object.fromEntries(jobs.map((j) => [j.title, j.location]));
  const locations = jobs.map((j) => j.location);
  assert.ok(locations.includes('Beloit, United States'), locations.join(' | '));
  assert.ok(locations.includes('Kuala Lumpur, Malaysia'), locations.join(' | '));
  // "Menstrie, CLK, GB" already reads as the United Kingdom: stored exactly as the feed wrote it.
  assert.ok(locations.includes('Menstrie, CLK, GB'), locations.join(' | '));
  for (const l of Object.values(by)) assert.ok(countriesFromLocation(l).length, l);
});
