'use strict';
/** PageUp: the offline parts, fixtures trimmed from live pages 2026-12-08 (CSU 873/je, PageUp 311/fb, Hydro Tasmania 901/en, Virginia Tech 968/cw). */
process.env.PAGEUP_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const pageup = require('../src/adapters/pageup');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('pageup-list.html');
const ITEMS = fixture('pageup-list-items.html');
const EMPTY = fixture('pageup-empty.html');
const JOB = fixture('pageup-job.html');

test('pageup: the slug is instance/site/locale, or host/path for a vanity host, from a bare slug or a board/job URL', () => {
  assert.equal(pageup.slugOf('873/je/en-us'), '873/je/en-us');
  assert.equal(pageup.slugOf('873/CW/en-US/'), '873/cw/en-us');
  assert.equal(pageup.slugOf('https://careers.pageuppeople.com/873/je/en-us/listing/?page=2&page-items=20'), '873/je/en-us');
  assert.equal(pageup.slugOf('https://careers.pageuppeople.com/968/cw/en-us/job/538026/custodial-services-worker'), '968/cw/en-us');
  assert.equal(pageup.slugOf('https://careers.pageuppeople.com/mob/901/en/en/listing/'), '901/en/en');
  assert.equal(pageup.slugOf('https://careersfortify.pageuppeople.com/en/listing/'), 'careersfortify.pageuppeople.com/en');
  assert.equal(pageup.slugOf('careersfortify.pageuppeople.com/en/job/492221/chief-financial-officer'), 'careersfortify.pageuppeople.com/en');
  assert.equal(pageup.careerUrl('873/je/en-us'), 'https://careers.pageuppeople.com/873/je/en-us/listing/');
  assert.equal(pageup.careerUrl('careersfortify.pageuppeople.com/en'), 'https://careersfortify.pageuppeople.com/en/listing/');
  for (const junk of ['', '873', '873/je', 'bad slug!', 'https://careers.thiess.com/', 'https://secure.pageuppeople.com/apply/100/aw', 'careers.pageuppeople.com', 'https://example.com/873/je/en-us/listing/']) {
    assert.throws(() => pageup.slugOf(junk), /PageUp HTTP 404 \(not found\)/, junk);
  }
});

test('pageup: a table list page gives each posting once (the rows are printed twice) with location, closing date and teaser', () => {
  const rows = pageup.parseListPage(LIST);
  assert.deepEqual(rows.map((r) => [r.id, r.title, r.location, r.closes_at]), [
    ['564510', "Soccer-Women's Asst Coach", 'Fresno', null],
    ['560784', 'Customer Relationship Management (CRM) Software Developer II', 'Fullerton', '2026-12-18T05:00:00Z'],
  ]);
  assert.equal(rows[0].path, '/873/je/en-us/job/564510/soccerwomens-asst-coach');
  assert.match(rows[0].summary, /^Fresno State Athletic Corporation is seeking/);
  assert.equal(pageup.nextPage(LIST), 2);
  assert.equal(pageup.isListPage(LIST), true);
  assert.deepEqual(pageup.boardSource(LIST), { instId: '873', site: 'je', language: 'en-us' });
});

test('pageup: an <li> template reads the same, the "Read More" link is not a second posting, and no more-link means the last page', () => {
  assert.deepEqual(pageup.parseListPage(ITEMS).map((r) => [r.id, r.title, r.location, r.summary]), [
    ['423951', 'Systems Engineer', null, 'PageUp Group is on the hunt for a Systems Engineer to join our Internal IT team.'],
    ['423949', 'Finance Analyst', null, 'PageUp is looking a Finance Analyst to join our Melbourne team.'],
  ]);
  assert.equal(pageup.nextPage(ITEMS), null);
});

test('pageup: an empty board is a list page with no rows; a strange page is not a list page', () => {
  assert.equal(pageup.isListPage(EMPTY), true);
  assert.deepEqual(pageup.parseListPage(EMPTY), []);
  assert.equal(pageup.nextPage(EMPTY), null);
  assert.equal(pageup.isListPage('<html><body>Down for maintenance</body></html>'), false);
});

test('pageup: a posting page becomes a job with the job-details HTML, advertised date, work type and department', () => {
  const p = pageup.parseJobPage(JOB);
  assert.equal(p.title, 'Custodial Services Worker');
  assert.equal(p.posted_at, '2026-12-07T14:00:00Z');
  assert.equal(p.work_type, 'Staff');
  assert.equal(p.department, 'Facilities Operations');
  assert.equal(p.categories, 'Housekeeping');
  assert.match(p.apply_url, /^https:\/\/secure\.dc4\.pageuppeople\.com\/apply\/968\/gateway\/default\.aspx\?c=apply&lJobID=538026&/);
  assert.match(p.description, /^<div class="job-card">/);
  assert.match(p.description, /Reporting to a Custodial Services Supervisor/);
  assert.doesNotMatch(p.description, /Advertised:|Back to search results|id="job-details"/);

  const row = { id: '538026', path: '/968/cw/en-us/job/538026/custodial-services-worker', title: 'x', location: 'Blacksburg', closes_at: null };
  const j = pageup.toJob(row, '968/cw/en-us', '968', p);
  assert.equal(j.external_id, 'pageup_968_538026');
  assert.equal(j.title, 'Custodial Services Worker');
  assert.equal(j.location, 'Blacksburg, Virginia');
  assert.equal(j.department, 'Facilities Operations');
  assert.equal(j.employment_type, 'Staff');
  assert.equal(j.url, 'https://careers.pageuppeople.com/968/cw/en-us/job/538026/custodial-services-worker');
  assert.equal(j.posted_at, '2026-12-07T14:00:00Z');
  assert.equal(j.description, p.description);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(pageup.parseJobPage('<html><body>Page not found</body></html>'), null);
});

test('pageup: a row whose posting page was not read stands on its own; a vanity board takes its instance id from the page', () => {
  const bare = pageup.toJob({ id: '564510', path: '/873/je/en-us/job/564510/soccerwomens-asst-coach', title: "Soccer-Women's Asst Coach", location: 'Fresno', closes_at: '2026-12-18T05:00:00Z' }, '873/je/en-us', null, null);
  assert.deepEqual([bare.external_id, bare.title, bare.location, bare.description, bare.posted_at, bare.raw_data.closes_at],
    ['pageup_873_564510', "Soccer-Women's Asst Coach", 'Fresno', null, null, '2026-12-18T05:00:00Z']);
  const vanity = pageup.toJob({ id: '492221', path: '/en/job/492221/chief-financial-officer', title: 'Chief Financial Officer', location: 'Sydney' }, 'careersfortify.pageuppeople.com/en', '689', null);
  assert.equal(vanity.external_id, 'pageup_689_492221');
  assert.equal(vanity.url, 'https://careersfortify.pageuppeople.com/en/job/492221/chief-financial-officer');
  const remote = pageup.toJob({ id: '1', title: 'Analyst', location: 'Remote' }, '873/cw/en-us', '873', { categories: 'Full Time, Hybrid (work in-person and remote)' });
  assert.equal(remote.workplace_type, 'hybrid');
});
