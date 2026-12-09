'use strict';
/**
 * isolved (isolvedhire.com): the ApplicantPro software on its second domain. Fixtures trimmed from live
 * answers 2026-12-08 (isolved's own board: 4 of its 30 rows, jobCount lowered to match; Union Bank;
 * Mohegan Lake Audi; "ABC Company", an empty board).
 */
process.env.ISOLVED_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const isolved = require('../src/adapters/isolved');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD_EMPTY = fixture('isolved-board-empty.html');
const LIST = JSON.parse(fixture('isolved-list.json'));
const LIST_EMPTY = JSON.parse(fixture('isolved-list-empty.json'));
const DETAILS = JSON.parse(fixture('isolved-job-details.json'));
const DETAILS_SHORT = JSON.parse(fixture('isolved-job-details-short.json'));
const JOB_PAGE = fixture('isolved-job-no-jsonld.html');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

test('isolved: the slug is the isolvedhire.com subdomain', () => {
  assert.equal(isolved.slugOf('GoUnion'), 'gounion');
  assert.equal(isolved.slugOf('https://gounion.isolvedhire.com/jobs/1914030.html'), 'gounion');
  assert.equal(isolved.slugOf('https://audimoheganlake.isolvedhire.com/jobs/'), 'audimoheganlake');
  assert.equal(isolved.careerUrl('isolved'), 'https://isolved.isolvedhire.com/jobs/');
  assert.throws(() => isolved.slugOf('www'), /isolved HTTP 404 \(not found\)/);
  assert.throws(() => isolved.slugOf('https://corus.applicantpro.com/jobs/'), /HTTP 404/);
  assert.throws(() => isolved.slugOf('not a slug'), /HTTP 404/);
});

test('isolved: a board with no logo has none; the id and name still read', () => {
  assert.deepEqual(isolved.parseBoardPage(BOARD_EMPTY), { domainId: '9986', companyName: 'ABC Company', logoUrl: null });
  // A posting page names the board too (fetchDescription leans on it).
  assert.equal(isolved.parseBoardPage(JOB_PAGE).domainId, '4499');
});

test('isolved: list rows become jobs keyed isolved_{id}, with the .html posting URL', () => {
  const { rows, count } = isolved.parseList(LIST);
  assert.equal(count, 4);
  const jobs = rows.map((r) => isolved.toJob(r, 'isolved'));
  assert.deepEqual(jobs.map((j) => j.external_id), ['isolved_1907546', 'isolved_1851834', 'isolved_1899157', 'isolved_1886858']);
  assert.deepEqual(jobs.map((j) => j.location), ['Hyderabad, IND', 'US', 'Springfield, MA, USA', 'Charlotte, NC, USA']);
  assert.deepEqual(jobs.map((j) => j.workplace_type), ['hybrid', 'remote', 'onsite', 'onsite']);
  assert.equal(jobs[0].url, 'https://isolved.isolvedhire.com/jobs/1907546.html');
  assert.equal(jobs[0].department, 'Development : Product Mgmt');
  assert.equal(jobs[0].posted_at, '2026-11-19T00:00:00.000Z');
  assert.deepEqual([jobs[2].salary_min, jobs[2].salary_max, jobs[2].salary_currency, jobs[2].salary_interval], [20, 20, 'USD', 'hour']);
  assert.deepEqual([jobs[3].salary_min, jobs[3].salary_max, jobs[3].salary_interval], [52000, null, 'year']);
  assert.equal(jobs[3].title, 'Sales Development Representative – Outbound | Early Careers');
  assert.deepEqual([jobs[1].salary_min, jobs[1].salary_currency, jobs[1].description], [null, null, null]);
});

test('isolved: job-details text carries the benefits line the page shows', () => {
  const d = isolved.detailDescription(DETAILS.data);
  assert.match(d, /^<p/);
  assert.match(d, /<p><strong>Benefits:<\/strong> Full Benefits, 401k, Medical, Vision, Dental<\/p>$/);
  assert.equal(isolved.detailDescription(DETAILS_SHORT.data), '<p>Please submit your application so that we can get you into our system!</p>');
});

test('isolved: an empty board is no jobs, not an error', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(decodeURIComponent(String(url)));
    return /\/jobs\/$/.test(url) ? html(BOARD_EMPTY) : json(LIST_EMPTY);
  });
  const { jobs, meta } = await isolved.fetchJobs('abc');
  assert.deepEqual(jobs, []);
  assert.deepEqual(meta, { companyName: 'ABC Company', logoUrl: null, capped: false });
  assert.deepEqual(seen, ['https://abc.isolvedhire.com/jobs/', 'https://abc.isolvedhire.com/core/jobs/9986?getParams={"isInternal":0}']);
});

test('isolved: a disabled board (302 to /notset.php ... disabled=1) is permanent; a 503 is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html('', 302, { location: 'http://test.isolvedhire.com/notset.php?test&root=32&disabled=1' }));
  await assert.rejects(isolved.fetchJobs('test'), (e) => /^isolved HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('busy', 503));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = assert.rejects(isolved.fetchJobs('gounion'), (e) => /isolved HTTP 503 \(retry\)/.test(e.message) && !permanent.test(e.message));
  for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(15000); }
  await p;
});

test('isolved: fetchDescription falls back to job-details when the posting page has no JSON-LD', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url));
    if (/\/jobs\/533167\.html$/.test(url)) return html(JOB_PAGE);
    if (/\/core\/jobs\/4499\/533167\/job-details$/.test(url)) return json(DETAILS_SHORT);
    return html('gone', 404);
  });
  assert.equal(await isolved.fetchDescription('https://audimoheganlake.isolvedhire.com/jobs/533167.html'),
    '<p>Please submit your application so that we can get you into our system!</p>');
  assert.deepEqual(seen, ['https://audimoheganlake.isolvedhire.com/jobs/533167.html', 'https://audimoheganlake.isolvedhire.com/core/jobs/4499/533167/job-details']);
  assert.equal(await isolved.fetchDescription('https://audimoheganlake.isolvedhire.com/jobs/1'), 'SKIP');
  // A closed posting whose page still loads.
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html(JOB_PAGE.replace('isActiveJob : true', 'isActiveJob : false')));
  assert.equal(await isolved.fetchDescription('https://audimoheganlake.isolvedhire.com/jobs/533167'), 'SKIP');
});
