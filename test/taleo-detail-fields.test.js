'use strict';
// Taleo title, place and posting date, read from real job pages saved 2026-12-16 (scripts and styles
// stripped; the page data in initialHistory and the template are as served). On that day 196 of the
// newest 200 live Taleo rows had no location and none had a posting date, so First Apply's searches,
// which always send a location, found about one Taleo job a day. See src/utils/taleo-page.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const tp = require('../src/utils/taleo-page');
const { countriesFromLocation } = require('../src/utils/location-countries');

const page = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const NOW = Date.UTC(2026, 11, 16, 12);
const day = (iso) => (iso ? iso.slice(0, 10) : iso);

test('Stony Brook: the title is the title, not a sentence of the description; the place is one place', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-stonybrook.html'), '2604212', { now: NOW });
  assert.equal(d.title, 'Supplier Diversity Program Coordinator');
  assert.equal(d.location, 'Stony Brook, NY, United States');
  assert.deepEqual(countriesFromLocation(d.location), ['us']);
  assert.equal(day(d.posted_at), '2026-12-15');
  assert.equal(d.department, 'Administrative & Professional (non-Clinical)');
  assert.ok(d.description && d.description.length > 1000);
});

test('Kaiser: no title link on the page; "State-City-Facility" is read as a US place', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-kaiser.html'), '1467437', { now: NOW });
  assert.equal(d.title, 'Licensed Masters Mental Health Professional');
  assert.equal(d.location, 'Modesto Stoddard Behavioral Health, Modesto, California, United States');
  assert.deepEqual(countriesFromLocation(d.location), ['us']);
  assert.equal(day(d.posted_at), '2026-12-16');
  assert.equal(d.employment_type, 'Full-time');
});

test('UPMC: "USA-PA-Carlisle" is the location, not the department', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-upmc.html'), '8520690962', { now: NOW });
  assert.equal(d.title, 'Professional Staff Nurse - NICU (Carlisle)');
  assert.equal(d.location, 'Carlisle, PA, United States');
  assert.equal(d.department, 'UPMC Carlisle');
});

test('BAE: "SA-04-Ad Damman-Dhahran" is Saudi Arabia; the description is not the department', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-bae.html'), '00140708', { now: NOW });
  assert.equal(d.title, 'Aviation Medicine Specialist');
  assert.equal(d.location, 'Dhahran, Ad Damman, Saudi Arabia');
  assert.deepEqual(countriesFromLocation(d.location), ['sa']);
  assert.equal(d.department, 'Safety Health and Wellbeing');
  // The page shows only a closing date: no posting date is made up from it.
  assert.equal(d.posted_at, null);
});

test('Hyatt: the title is decoded ("%26" was stored as is) and "US-CA-San Francisco" is California', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-hyatt.html'), 'SAN036001', { now: NOW });
  assert.equal(d.title, 'Director of Sales & Marketing');
  assert.equal(d.location, 'San Francisco, CA, United States');
  assert.deepEqual(countriesFromLocation(d.location), ['us']);
});

test('Dubai Government: "16/12/2026" is read day first; no place on the page stays null', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-dubai.html'), '26003502', { now: NOW });
  assert.equal(d.title, 'Inspection & Compliance');
  assert.equal(day(d.posted_at), '2026-12-16');
  assert.equal(d.location, null);
});

test('Alberta Health: the posting date, and the facility from its "Primary Location:" line', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-alberta.html'), 'ALB00596099', { now: NOW });
  assert.equal(d.title, 'Registered Nurse');
  assert.equal(day(d.posted_at), '2026-12-16');
  // The page names the facility only; the region and town come from src/utils/taleo-regions.js.
  assert.equal(d.location, 'Royal Alexandra Hospital');
});

test('a spaced dash stays inside its part; a colliding state code is read by any town in the tree', () => {
  assert.equal(tp.normaliseTaleoLocation("Florida-Miami-Nicklaus Children's Hospital - Main Hospital Campus"),
    "Nicklaus Children's Hospital - Main Hospital Campus, Miami, Florida, United States");
  assert.equal(tp.normaliseTaleoLocation('AL-Selma-Vaughan Regional Medical Center'),
    'Vaughan Regional Medical Center, Selma, AL, United States');
  assert.deepEqual(countriesFromLocation(tp.normaliseTaleoLocation('AL-Selma-Vaughan Regional Medical Center')), ['us']);
});

test('a page whose job number is not where the template puts it is not read by position', () => {
  assert.equal(tp.readTaleoFields(page('taleo-job-stonybrook.html'), '9999999'), null);
  assert.ok(tp.readTaleoFields(page('taleo-job-stonybrook.html'), '2604212'));
});

test('a closed requisition page has no title, so the crawl skips it', () => {
  const d = tp.parseTaleoDetail(page('taleo-job-unavailable.html'), '2606528', { now: NOW });
  assert.equal(d.title, null);
});

test('normaliseTaleoLocation: country, region and city codes as Taleo writes them', () => {
  const cases = [
    ['US-NY-Stony Brook', 'Stony Brook, NY, United States', ['us']],
    ['IN-RJ-Jaipur', 'Jaipur, RJ, India', ['in']],
    ['IND-AP-Hyderabad', 'Hyderabad, AP, India', ['in']],
    ['NZL-SI-Dunedin', 'Dunedin, SI, New Zealand', ['nz']],
    ['JP-Hokkaido-Niseko', 'Niseko, Hokkaido, Japan', ['jp']],
    ['Poland-Krakow-Krakow', 'Krakow, Poland', ['pl']],
    ['CA-AB-Edmonton', 'Edmonton, AB, Canada', ['ca']],
    ['Florida-Coconut Creek', 'Coconut Creek, Florida, United States', ['us']],
    ['TEXAS-SUGAR LAND', 'SUGAR LAND, TEXAS, United States', ['us']],
    ['UK-England-York', 'York, England, United Kingdom', ['gb']],
    ['Japan-Kanagawa-Ken-Atsugi', 'Atsugi, Kanagawa-Ken, Japan', ['jp']],
  ];
  for (const [raw, want, countries] of cases) {
    const got = tp.normaliseTaleoLocation(raw);
    assert.equal(got, want, raw);
    assert.deepEqual(countriesFromLocation(got), countries, raw);
  }
  // A first part that names no country or state, or a place already in comma form, is left alone.
  assert.equal(tp.normaliseTaleoLocation('Hong Kong West Cluster-Grantham Hospital'), 'Hong Kong West Cluster-Grantham Hospital');
  assert.equal(tp.normaliseTaleoLocation('Doha'), 'Doha');
  assert.equal(tp.normaliseTaleoLocation('Stony Brook, NY, United States'), 'Stony Brook, NY, United States');
  // "CA-San Diego" is a town of California, "GA-..." of Georgia, not Canada or Gabon.
  assert.equal(tp.normaliseTaleoLocation('CA-San Diego'), 'San Diego, CA, United States');
  assert.equal(tp.normaliseTaleoLocation('Georgia-Atlanta'), 'Atlanta, Georgia, United States');
  assert.equal(tp.normaliseTaleoLocation('Georgia-Tbilisi'), 'Tbilisi, Georgia');
});

test('cleanTitle: decodes Taleo encoding; rejects markup and description sentences', () => {
  assert.equal(tp.cleanTitle('F%26B Team Leader'), 'F&B Team Leader');
  assert.equal(tp.cleanTitle('Product Integration Specialist %7C Product Development %26 Design'),
    'Product Integration Specialist | Product Development & Design');
  assert.equal(tp.cleanTitle('iOS Developer'), 'iOS Developer');
  assert.equal(tp.cleanTitle('or hiring range) to be offered for this position is noted below, it represents S'), null);
  assert.equal(tp.cleanTitle('…%3C/span%3E%3C/p%3E'), null);
  assert.equal(tp.cleanTitle('!*!%3Cp%3EQatar Airways is pleased to announce'), null);
  assert.equal(tp.cleanTitle('true'), null);
});

test('parsePostingDate: the formats Taleo and SuccessFactors pages write', () => {
  const p = (s, o) => day(tp.parsePostingDate(s, { now: NOW, ...o }));
  assert.equal(p('Dec 16, 2026, 12\\:01\\:00 AM'), '2026-12-16');
  assert.equal(p('16-Dec-2026, 1:28:02 PM'), '2026-12-16');
  assert.equal(p('30/Dec/2026, 11:59:00 PM'), null); // in the future: a closing date, not a posting date
  assert.equal(p('05/Jan/26'), '2026-01-05');
  assert.equal(p('15 dic 2026'), '2026-12-15');
  assert.equal(p('16.12.26'), '2026-12-16');
  assert.equal(p('16-12-2026, 2:33:48 PM'), '2026-12-16');
  assert.equal(p('12/03/2026'), null); // could be 12 March or 3 December: not guessed
  assert.equal(p('12/03/2026', { order: 'mdy' }), '2026-12-03');
  assert.equal(p('2026-10-22T10:21:20.000+0000'), '2026-10-22');
});

test('SelectMinds page (Taleo sends MD Anderson and McLaren there): title and place', () => {
  assert.deepEqual(tp.parseSelectMindsPage(page('selectminds-job-mdanderson.html')), {
    title: 'Manager, HR Service Center - HR Service Center',
    location: 'United States, Texas, Houston, Houston (TX Med Ctr)',
  });
  const mclaren = tp.parseSelectMindsPage(page('selectminds-job-mclaren.html'));
  assert.equal(mclaren.title, 'Registered Nurse Casual - Emergency Services');
  assert.equal(mclaren.location, 'Mount Pleasant, Michigan');
  assert.deepEqual(countriesFromLocation(mclaren.location), ['us']);
});

test('taleoCareerSite: a redirect to an employer site root with ?job= is the Phenom posting', () => {
  assert.deepEqual(tp.taleoCareerSite(['https://bswhealth.taleo.net/careersection/ex/jobdetail.ftl?job=26014275&lang=en',
    'https://jobs.bswhealth.com/?job=26014275&lang=en']),
  { url: 'https://jobs.bswhealth.com/us/en/job/26014275', host: 'jobs.bswhealth.com', job: '26014275' });
});

// The adapter's request path, with the network replaced by the saved pages.
test('fetchJobDetail: a board moved to Phenom gives the posting, not the home page\'s "Careers at ..." title', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    if (/bswhealth\.taleo\.net/.test(url)) {
      return new Response('', { status: 302, headers: { location: 'https://jobs.bswhealth.com?job=26014275&lang=en' } });
    }
    if (String(url) === 'https://jobs.bswhealth.com/us/en/job/26014275') return new Response(page('phenom-job-bswhealth.html'), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  const { fetchJobDetail } = require('../src/adapters/taleo');
  const d = await fetchJobDetail('bswhealth', 'ex', '26014275');
  assert.equal(d.title, 'RN ECMO Specialist');
  assert.equal(d.location, 'Dallas, Texas, United States');
  assert.equal(day(d.posted_at), '2026-10-22');
  // The site's home page is never requested.
  assert.ok(!seen.some((u) => /jobs\.bswhealth\.com\/?\?job=/.test(u)), seen.join(' '));
});

test('fetchJobDetail: a board moved to SelectMinds (over http://) gives its title and place', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async (url) => {
    if (/mdanderson\.taleo\.net/.test(url)) {
      return new Response('', { status: 302, headers: { location: 'http://mdanderson.referrals.selectminds.com/jobs/manager-hr-service-center-79278' } });
    }
    if (String(url).startsWith('https://mdanderson.referrals.selectminds.com/')) return new Response(page('selectminds-job-mdanderson.html'), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  const { fetchJobDetail } = require('../src/adapters/taleo');
  const d = await fetchJobDetail('mdanderson', 'MDA_ex', '183937');
  assert.equal(d.title, 'Manager, HR Service Center - HR Service Center');
  assert.equal(d.location, 'United States, Texas, Houston, Houston (TX Med Ctr)');
});

test('fetchJobDetail: a Taleo page is read in place', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async () => new Response(page('taleo-job-upmc.html'), { status: 200 });
  const { fetchJobDetail } = require('../src/adapters/taleo');
  const d = await fetchJobDetail('upmcjobs', 'UPMC_External', '8520690962');
  assert.equal(d.location, 'Carlisle, PA, United States');
  assert.equal(d.title, 'Professional Staff Nurse - NICU (Carlisle)');
});
