'use strict';
/** Paradox career sites: the offline parts, fixtures trimmed from live pages 2026-12-08 (careers.pilotcompany.com, enzo81.sites.paradox.ai). */
process.env.PARADOX_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const paradox = require('../src/adapters/paradox');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('paradox-list.html');
const CHAT = fixture('paradox-list-chat.html');
const JOB = fixture('paradox-job.html');
const NO_LD = fixture('paradox-job-no-jsonld.html');

test('paradox: the slug is the tenant label for sites.paradox.ai and the host for a custom domain', () => {
  assert.equal(paradox.slugOf('Enzo81'), 'enzo81');
  assert.equal(paradox.slugOf('enzo81.sites.paradox.ai'), 'enzo81');
  assert.equal(paradox.slugOf('https://enzo81.sites.paradox.ai/aws-cloud-architect/job/P1-1335184-1'), 'enzo81');
  assert.equal(paradox.slugOf('https://careers.fedex.com/jobs/page/3?page_size=100'), 'careers.fedex.com');
  assert.equal(paradox.slugOf('careers.pilotcompany.com'), 'careers.pilotcompany.com');
  assert.equal(paradox.careerUrl('enzo81'), 'https://enzo81.sites.paradox.ai/jobs');
  assert.equal(paradox.careerUrl('careers.fedex.com'), 'https://careers.fedex.com/jobs');
  for (const junk of ['', 'bad slug!', 'cdn', 'cdn.sites.paradox.ai', 'x.preview.sites.paradox.ai', 'https://olivia.paradox.ai/co/Enzo29/Job?job_id=P1-1335184-1', 'www.paradox.ai', 'sites.paradox.ai']) {
    assert.throws(() => paradox.slugOf(junk), /Paradox HTTP 404 \(not found\)/, junk);
  }
});

test('paradox: a list page gives the rows, the total, the page size in use and the sizes the site offers', () => {
  const p = paradox.parseListPage(LIST);
  assert.equal(p.total, 1999);
  assert.equal(p.pageSize, 20);
  assert.deepEqual(p.sizes, [10, 20]);
  assert.equal(p.jobs.length, 2);
  assert.equal(p.jobs[0].title, 'Deli Production Team Member');
  assert.equal(paradox.jobIdOf(p.jobs[0]), 'F4CA6E631DC27A22BF55FC5192B3B5D4');
  // No page-size select on the page: the default size stands and no larger one is asked for.
  const c = paradox.parseListPage(CHAT);
  assert.deepEqual([c.total, c.pageSize, c.sizes, c.jobs.length], [452, 10, [], 1]);
  assert.equal(paradox.parseListPage('<html><body>Site Not Found</body></html>'), null);
  assert.equal(paradox.parseState('<script>window.__PRELOAD_STATE__ = {"jobSearch":{"jobs":[</script>'), null);
});

test('paradox: a row and its posting JSON-LD become a job; the id is the last part of the posting path', () => {
  const row = paradox.parseListPage(LIST).jobs[0];
  const j = paradox.toJob(row, 'careers.pilotcompany.com', paradox.parsePosting(JOB));
  assert.equal(j.external_id, 'paradox_careers.pilotcompany.com_F4CA6E631DC27A22BF55FC5192B3B5D4');
  assert.equal(j.title, 'Deli Production Team Member');
  assert.equal(j.location, 'Nisku, AB, CA');
  assert.equal(j.employment_type, 'Full Time');
  assert.equal(j.workplace_type, null);
  assert.equal(j.url, 'https://careers.pilotcompany.com/deli-production-team-member/job/F4CA6E631DC27A22BF55FC5192B3B5D4');
  assert.equal(j.posted_at, '2026-12-07T22:51:15.196300+00:00');
  assert.match(j.description, /^<div class='description'><strong>Company Description<\/strong>/);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.raw_data.requisition_id, '744000165818889');
  assert.match(j.raw_data.apply_url, /^https:\/\/jobs\.smartrecruiters\.com\/PilotCompany\//);
});

test('paradox: a row whose posting was not read stands on its own; a chat-apply tenant keeps its apply link in raw_data only', () => {
  const row = paradox.parseListPage(CHAT).jobs[0];
  const j = paradox.toJob(row, 'enzo81', null);
  assert.equal(j.external_id, 'paradox_enzo81_P1-1335184-1');
  assert.deepEqual([j.title, j.location, j.description, j.posted_at, j.employment_type], ['AWS Cloud Architect', 'Nashville, TN, US', null, null, null]);
  assert.equal(j.url, 'https://enzo81.sites.paradox.ai/aws-cloud-architect/job/P1-1335184-1');
  assert.equal(j.raw_data.apply_url, 'https://olivia.paradox.ai/co/Enzo29/Job?job_id=P1-1335184-1');
  // requisitionID is null on some sites (FedEx); a remote row; a JSON-LD pay range.
  const r = paradox.toJob({ title: 'Courier', originalURL: 'courier/job/P25-1-2', requisitionID: null, isRemote: true, locations: [], employmentType: [] }, 'careers.fedex.com',
    { employmentType: ['PART_TIME'], baseSalary: { currency: 'USD', value: { unitText: 'HOUR', minValue: '18', maxValue: '22.5' } } });
  assert.deepEqual([r.external_id, r.workplace_type, r.employment_type, r.location, r.salary_min, r.salary_max, r.salary_currency, r.salary_interval],
    ['paradox_careers.fedex.com_P25-1-2', 'remote', 'Part-time', null, 18, 22.5, 'USD', 'hour']);
});

test('paradox: a posting page with no JSON-LD gives its text from div.job-detail-content', () => {
  assert.equal(paradox.parsePosting(NO_LD), null);
  const d = paradox.pageDescription(NO_LD);
  assert.match(d, /^<p><strong style="font-size: 16px;">Why You'll Love Working for Us:<\/strong><\/p>/);
  assert.doesNotMatch(d, /<footer>|job-detail-content/);
  const j = paradox.toJob({ title: 'AWS Cloud Architect', originalURL: 'aws-cloud-architect/job/P1-1335184-1', locations: [] }, 'enzo81', null, d);
  assert.equal(j.description, d);
  assert.equal(paradox.pageDescription('<html><body>nothing</body></html>'), null);
});
