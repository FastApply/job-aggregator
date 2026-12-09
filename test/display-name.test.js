'use strict';
// Phase 2.4: employer display names (src/utils/display-name.js) and page names (src/enrich/board-page.js
// nameOf). Cases are real prod names and live page titles from 2026-12-09.
const test = require('node:test');
const assert = require('node:assert/strict');
const { displayName, isWeakName, pageNameMatches } = require('../src/utils/display-name');
const { nameOf, cleanTitle } = require('../src/enrich/board-page');

test('display names drop legal suffixes and careers words, unshout, and unslug', () => {
  const cases = {
    'ALL OUT PATIO SOLUTIONS LLC': 'All Out Patio Solutions',
    'DAY AND NIGHT IMPORT, S.L.': 'Day and Night Import',
    "SKI'S TRUCK & RV SALES": "Ski's Truck & RV Sales",
    'CAP CITY SUPPORTED LIVING': 'Cap City Supported Living',
    'THE CPA GROUP': 'The CPA Group',
    'ABC SUPPLY CO': 'ABC Supply Co',
    'Accredo-External-Careers': 'Accredo',
    'Abell Pest Control Careers': 'Abell Pest Control',
    'Careers-rockwood': 'Rockwood',
    'Jobs at Acme': 'Acme',
    'dunder-mifflin': 'Dunder Mifflin',
    'Stegmann Systems GmbH': 'Stegmann Systems',
    'Die TUM Campus Heilbronn gGmbH': 'Die TUM Campus Heilbronn',
    'Acme, Inc.': 'Acme',
    'KPMG LLP': 'KPMG',
    'Telenor ASA': 'Telenor',
    'rheinland relations ®': 'rheinland relations',
    'KWM Karl Weisshaar Ing. GmbH': 'KWM Karl Weisshaar Ing.',
    'Trouw Nutrition Mexico, S.A. de C.V.': 'Trouw Nutrition Mexico',
    'strivion-gmbh': 'Strivion',
    'papperts GmbH': 'papperts',
    'Empire Candle Co., LLC': 'Empire Candle Co.',
    'Careers: Acme': 'Acme',
    '11105 Expedia, Inc.': 'Expedia',
    '4595 Food Market Corp dba Josephs Classic Market': 'Josephs Classic Market',
    '801 Ventures LLC DBA Twelve Stones': 'Twelve Stones',
    '606 Supply Co. Internal': '606 Supply Co.',
    'Acme (Internal)': 'Acme',
    '360 Staffing Limited': '360 Staffing',
    'Marina Bay Sands Pte Ltd': 'Marina Bay Sands',
    'Affiliated Resources, LLC.': 'Affiliated Resources',
    'Baz Partners LLP.': 'Baz Partners',
    // Page-title wrappers around a name read off a board page.
    'Home - Akima': 'Akima',
    'Home - Jobs at Home Affairs': 'Home Affairs',
    'Career Opportunities at Knorr-Bremse Group': 'Knorr-Bremse Group',
    'Career Opportunities - Acadia Healthcare': 'Acadia Healthcare',
    'Career and Job Opportunities - Isys Technologies': 'Isys Technologies',
    'Beaumont Hospital - Contact Us': 'Beaumont Hospital',
    'Welcome to Acme Corp': 'Acme',
    'Acme | Home': 'Acme',
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(displayName(raw), want, raw);
  // Left alone: real names that only look like the patterns.
  for (const keep of ['XSYS', 'DEXIS', 'IKEA', 'H&M', '3M', 'AB Volvo', 'Blueprint Recruiting', 'Industry Elite Recruiting',
    'The A Career', 'Career Executive Search', 'Careers By Design', '801 Restaurant Group', '501 Auctions', '2023 CP', '1776 Companies', 'International Paper', 'Fish Window Cleaning', 'janatechnology', 'Moss & Co',
    'Home Instead', 'Home Rule', 'Welcome Homes', 'Contact Energy']) {
    assert.equal(displayName(keep), keep, keep);
  }
  assert.equal(displayName('0005a0af-b8ae-4a24-9ae3-458109fffbda'), null, 'a Paylocity board id is no name');
  assert.equal(displayName(''), null);
  assert.equal(displayName('  '), null);
});

test('placeholder labels are not names', () => {
  const { isPlaceholderName } = require('../src/utils/display-name');
  for (const p of ['DO NOT USE', 'Do Not Use', 'All Jobs - DO NOT USE', 'DO NOT USE - All Job Postings', "Don't use", 'All', 'Default', 'all jobs'])
    assert.equal(isPlaceholderName(p), true, p);
  // Shown as no name (null), counted weak so a better source can replace it; a tagged real name keeps the name.
  for (const p of ['DO NOT USE', 'Z. Do Not Use', 'Default', 'All Current Openings', 'Confidential (Do Not Use)']) {
    assert.equal(displayName(p), null, p);
    assert.equal(isWeakName(p), true, p);
  }
  assert.equal(displayName('DO NOT USE - Keolis Canada'), 'Keolis Canada');
  assert.equal(displayName('BDO Norge (DEMO FROM SALES PROCESS - DO NOT USE)'), 'BDO Norge');
  assert.equal(pageNameMatches('Foster Farms', 'Default'), true, 'a placeholder board name is no evidence against the page');
  for (const n of ['ALLWEST Testing and Engineering', 'Old Fort Banking Co', 'Test Equipment Distributors', 'Allstate', 'Default Gear', 'Main Street Bank'])
    assert.equal(isPlaceholderName(n), false, n);
});

test('weak names: empty, ids, slugs and careers labels', () => {
  for (const w of ['', null, '0005a0af-b8ae-4a24-9ae3-458109fffbda', 'proslide', 'career-serviceone', 'careers-es-kiwa',
    'die-tum-campus-heilbronn-ggmbh', 'exponent.run', '12345']) assert.equal(isWeakName(w), true, String(w));
  for (const s of ['Proslide Technology', 'IKEA', 'Woodmans Inc', 'Abell Pest Control Careers']) assert.equal(isWeakName(s), false, s);
});

test('a page name is used only when it matches the board', () => {
  assert.equal(pageNameMatches('Proslide Technology', 'proslide'), true);
  assert.equal(pageNameMatches('team.blue Denmark', 'teambluedenmark'), true);
  assert.equal(pageNameMatches('Trainee Trøndelag', 'traineetrondelag'), true);
  assert.equal(pageNameMatches('ServiceOne', 'career-serviceone'), true);
  assert.equal(pageNameMatches('Bel Air Senior Living Community', 'belaircare'), true);
  assert.equal(pageNameMatches('Woodmans Inc', '0005a0af-b8ae-4a24-9ae3-458109fffbda'), true, 'an id is no evidence against');
  assert.equal(pageNameMatches('Zealous Consultancy', ''), true);
  assert.equal(pageNameMatches('IKI', 'iki-1732802603'), true, 'Teamtailor creation stamp ignored');
  assert.equal(pageNameMatches('Job&Talent', 'jobandtalent'), true);
  assert.equal(pageNameMatches('American Income Life Insurance Company', 'lunaagencies'), false);
  assert.equal(pageNameMatches('Atlantic.vc', 'foodlabs'), false);
  assert.equal(pageNameMatches('Highmark Credit Union', 'hfcufinancialservicesllc'), false);
  assert.equal(pageNameMatches('Exclusive', 'exc'), false);
});

test('page names: og:site_name, else a cleaned title; vendor and error titles refused', () => {
  assert.equal(nameOf('<meta property="og:title" content="Current Openings"><meta property="og:site_name" content="LEEP Forward">'), 'LEEP Forward');
  assert.equal(nameOf('<title>WhiteDog Cyber - Career Page</title>'), 'WhiteDog Cyber');
  assert.equal(nameOf('<title>Jobs bei Stegmann Systems GmbH</title>'), 'Stegmann Systems GmbH');
  assert.equal(nameOf('<title>Woodmans Inc - Job Opportunities</title>'), 'Woodmans Inc');
  assert.equal(nameOf('<title>Contactout Careers</title>'), 'Contactout');
  assert.equal(nameOf('<title>iCIMS Careers Portal</title>'), null);
  assert.equal(nameOf('<title>Customizable ATS &amp; hiring software | Tellent Recruitee</title>'), null);
  assert.equal(nameOf('<title>404 page not found</title>'), null);
  assert.equal(nameOf('<title>Current Openings</title>'), null);
  assert.equal(cleanTitle('Careers at Acme &amp; Sons'), 'Acme & Sons');
});
