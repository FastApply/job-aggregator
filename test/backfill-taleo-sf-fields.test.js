'use strict';
// scripts/backfill-taleo-sf-fields.js: what it changes on stored rows. The rows are shaped like live
// rows read from the board API on 2026-12-16 (titles, locations and departments as stored).
const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.DATABASE_URL;
const b = require('../scripts/backfill-taleo-sf-fields');

const taleo = (over) => ({ ats: 'taleo', url: 'https://kp.taleo.net/careersection/External/jobdetail.ftl?job=1467437&lang=en',
  title: 'Physical Therapist', location: null, department: null, posted_at: null, ...over });

test('stored repair: encoded title decoded, description cleared from department, location tree moved', () => {
  assert.deepEqual(b.storedRepair(taleo({ title: 'F%26B Team Leader' })), { title: 'F&B Team Leader' });
  assert.deepEqual(b.storedRepair(taleo({ department: '!*!%3Cdiv%3E %3Cb%3EJob Summary%5C:%3C/b' })), { department: null });
  assert.deepEqual(b.storedRepair(taleo({ department: 'USA-PA-Carlisle' })),
    { department: null, location: 'Carlisle, PA, United States' });
  assert.deepEqual(b.storedRepair(taleo({ location: 'US-NY-Stony Brook' })), { location: 'Stony Brook, NY, United States' });
  // Nothing to repair, and a whitespace-only difference is not a repair (it would re-index the row).
  assert.equal(b.storedRepair(taleo({ title: 'Office Coordinator  - Primary Care', department: 'Nursing' })), null);
});

test('stored repair, SuccessFactors: only a location whose postcode hid the country', () => {
  const sf = (location) => ({ ats: 'successfactors', title: 'Lab Technician', location, posted_at: '2026-12-16' });
  assert.deepEqual(b.storedRepair(sf('Plentong, 01, MY, 81750')), { location: 'Plentong, Malaysia' });
  assert.equal(b.storedRepair(sf('Goiânia, BR')), null);
  assert.equal(b.storedRepair(sf(null)), null);
});

test('which rows need their page read', () => {
  assert.equal(b.needsPage(taleo({}), null), true); // no place, no date
  assert.equal(b.needsPage(taleo({ location: 'Dallas, TX', posted_at: '2026-12-01' }), null), false);
  assert.equal(b.needsPage(taleo({ location: 'Dallas, TX', posted_at: '2026-12-01', title: 'Careers at Baylor Scott &amp; White Health' }), null), true);
  assert.equal(b.needsPage(taleo({ recent: false }), null), false); // outside SINCE_DAYS
  const sf = { ats: 'successfactors', location: null, posted_at: '2026-12-16' };
  assert.equal(b.needsPage({ ...sf, source: 'sitemap' }, null), true);
  assert.equal(b.needsPage({ ...sf, source: 'rss' }, null), false); // the crawl reads the whole feed
});

test('page repair fills only what is empty, and replaces a title that is not a title', () => {
  const detail = { title: 'RN ECMO Specialist', location: 'Dallas, Texas, United States', posted_at: '2026-10-22T10:21:20.000Z', department: 'Nursing' };
  assert.deepEqual(b.pageRepair(taleo({ title: 'Careers at Baylor Scott &amp; White Health' }), null, detail), {
    location: 'Dallas, Texas, United States', posted_at: '2026-10-22T10:21:20.000Z', title: 'RN ECMO Specialist', department: 'Nursing',
  });
  // A stored place and date stay; a good title stays.
  assert.equal(b.pageRepair(taleo({ title: 'RN ECMO Specialist', location: 'Dallas, TX', posted_at: '2026-10-01', department: 'Nursing' }), null, detail), null);
  // A SelectMinds og:title with the place on the end is replaced by the page's heading.
  const md = { title: 'Patient Care Technician - Melanoma/Sarcoma', location: 'United States, Texas, Houston, Houston (TX Med Ctr)', posted_at: null };
  assert.deepEqual(b.pageRepair(taleo({ title: 'Patient Care Technician - Melanoma/Sarcoma in United States, Texas, Houston, Houston (TX Med Ctr)' }), null, md),
    { location: md.location, title: md.title });
  assert.equal(b.pageRepair(taleo({}), null, null), null); // page gone: nothing changes
});

test('taleoTarget: tenant, portal and job number from a stored URL', () => {
  assert.deepEqual(b.taleoTarget('https://hyatt.taleo.net/careersection/10880/jobdetail.ftl?job=BAL002554&lang=en'),
    { tenant: 'hyatt', portal: '10880', jobId: 'BAL002554' });
  assert.equal(b.taleoTarget('https://example.com/job/1'), null);
});

const ahs = (over) => ({ ats: 'taleo', url: 'https://albertahs.taleo.net/careersection/AHS_External_Career_Site/jobdetail.ftl?job=ALB00596099&lang=en',
  title: 'Registered Nurse', location: null, department: null, posted_at: null, ...over });

test('one-region employer: pass 1 gives the region, pass 2 the page\'s facility and town', () => {
  const fixed = b.storedRepair(ahs({}));
  assert.deepEqual(fixed, { location: 'Alberta, Canada' });
  // A region-only place still wants the page, even with a date.
  assert.equal(b.needsPage(ahs({ posted_at: '2026-12-16' }), fixed), true);
  const detail = { title: 'Registered Nurse', location: 'Royal Alexandra Hospital, Edmonton, Alberta, Canada', posted_at: '2026-12-16T00:00:00.000Z' };
  assert.deepEqual(b.pageRepair(ahs({}), fixed, detail), { location: detail.location, posted_at: detail.posted_at });
  // A stored town with no country gets the state; another employer's empty place stays empty.
  const mt = { ...ahs({ location: 'Helena' }), url: 'https://mtstatejobs.taleo.net/careersection/200/jobdetail.ftl?job=26142305&lang=en' };
  assert.deepEqual(b.storedRepair(mt), { location: 'Helena, Montana, United States' });
  assert.equal(b.storedRepair({ ...ahs({}), url: 'https://cognizant.taleo.net/careersection/Lateral/jobdetail.ftl?job=1&lang=en' }), null);
});
