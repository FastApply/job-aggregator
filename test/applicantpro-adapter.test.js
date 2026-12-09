'use strict';
/** ApplicantPro: the offline parts, fixtures trimmed from live answers 2026-12-08 (LYT, Corus International). */
process.env.APPLICANTPRO_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const applicantpro = require('../src/adapters/applicantpro');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD = fixture('applicantpro-board.html');
const LIST = JSON.parse(fixture('applicantpro-list.json'));
const LIST_CORUS = JSON.parse(fixture('applicantpro-list-corus.json'));
const DETAILS = JSON.parse(fixture('applicantpro-job-details.json'));
const JOB_PAGE = fixture('applicantpro-job.html');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
const PHP_ERROR = '<p>Unable to process request properly. Here is the error message we received:</p>\n<p>htmlspecialchars_decode() expects parameter 1 to be string, null given</p>';

test('applicantpro: the slug is the subdomain, from a bare name, a board URL, a posting URL or a "name@host" row', () => {
  assert.equal(applicantpro.slugOf('Corus'), 'corus');
  assert.equal(applicantpro.slugOf('https://corus.applicantpro.com/jobs/'), 'corus');
  assert.equal(applicantpro.slugOf('https://notifyMD.applicantpro.com/jobs/4271251'), 'notifymd');
  assert.equal(applicantpro.slugOf('lyt.applicantpro.com'), 'lyt');
  assert.equal(applicantpro.slugOf('LYT@lyt.applicantpro.com'), 'lyt');
  assert.equal(applicantpro.careerUrl('corus'), 'https://corus.applicantpro.com/jobs/');
  assert.throws(() => applicantpro.slugOf('www'), /ApplicantPro HTTP 404 \(not found\)/);
  assert.throws(() => applicantpro.slugOf('https://www.applicantpro.com/openings/corus/jobs'), /HTTP 404/);
  assert.throws(() => applicantpro.slugOf('https://gounion.isolvedhire.com/jobs/'), /HTTP 404/);
  assert.throws(() => applicantpro.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => applicantpro.slugOf(''), /HTTP 404/);
});

test('applicantpro: the board page names the numeric board id, the employer and its logo', () => {
  assert.deepEqual(applicantpro.parseBoardPage(BOARD), {
    domainId: '19903', companyName: 'LYT', logoUrl: 'https://lyt.applicantpro.com/images/4/19903/20260616154025-LYT_logoFB.jpg',
  });
  assert.equal(applicantpro.parseBoardPage('<html><body>Down for maintenance</body></html>'), null);
});

test('applicantpro: a list answer gives each opening once; anything else is not an empty board', () => {
  const { rows, count } = applicantpro.parseList(LIST);
  assert.deepEqual(rows.map((r) => r.id), [4195801, 4158903, 4223996]);
  assert.equal(count, 3);
  assert.equal(applicantpro.parseList({ success: true, data: { jobs: [LIST.data.jobs[0], LIST.data.jobs[0]], jobCount: 2 } }).rows.length, 1);
  assert.throws(() => applicantpro.parseList(null), /unexpected answer \(retry\)/);
  assert.throws(() => applicantpro.parseList({ success: false, message: 'Server error' }), /\(retry\)/);
  assert.throws(() => applicantpro.parseList({ success: true, data: {} }), /\(retry\)/);
});

test('applicantpro: a list row and its job-details become a job with pay, date, workplace and HTML text', () => {
  const j = applicantpro.toJob(LIST.data.jobs[0], 'lyt', DETAILS.data);
  assert.equal(j.external_id, 'applicantpro_4195801');
  assert.equal(j.title, 'Controller');
  assert.equal(j.department, 'Finance');
  assert.equal(j.location, 'US'); // city "Remote", jobLocation "Remote, Remote 0000, US"
  assert.equal(j.workplace_type, 'remote');
  assert.equal(j.employment_type, 'Full Time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [94000, 142000, 'USD', 'year']);
  assert.equal(j.posted_at, '2026-09-02T00:00:00.000Z');
  assert.equal(j.url, 'https://lyt.applicantpro.com/jobs/4195801');
  assert.match(j.description, /^<p style=/);
  assert.match(j.description, /Job Title:/);
  assert.deepEqual(j.raw_data, { id: 4195801, slug: 'lyt', domain_id: 19903, pay_type: 'Salary', pay_details: null, classification: null, closes: null });
  // The title's trailing space goes; pay written without commas reads the same.
  const k = applicantpro.toJob(LIST.data.jobs[2], 'lyt');
  assert.deepEqual([k.title, k.salary_min, k.salary_max, k.description], ['Strategic Account Executive, Western Region', 109000, 326000, null]);
});

test('applicantpro: a row with no city keeps its free-text place without the postal code; no pay is no pay', () => {
  const j = applicantpro.toJob(LIST_CORUS.data.jobs[0], 'corus');
  assert.equal(j.external_id, 'applicantpro_4287849');
  assert.equal(j.location, 'El Salvador'); // jobLocation "El Salvador, 11101"
  assert.equal(j.department, 'Latin America & the Caribbean');
  assert.equal(j.employment_type, 'Regular Full -Time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.posted_at, '2026-11-25T00:00:00.000Z');
  assert.equal(j.raw_data.closes, '2026-12-25T00:00:00.000Z');
});

test('applicantpro: locations, dates, workplace words and pay shapes seen live', () => {
  const loc = applicantpro.rowLocation;
  assert.equal(loc({ city: 'Cincinnati', abbreviation: 'OH', iso3: 'USA', jobLocation: 'Cincinnati, OH, United States, 45202' }), 'Cincinnati, OH, USA');
  assert.equal(loc({ city: 'Rabat', abbreviation: null, iso3: 'MAR', jobLocation: 'Rabat, Morocco' }), 'Rabat, MAR');
  assert.equal(loc({ city: '', abbreviation: null, iso3: 'USA', jobLocation: '00000, US' }), 'US');
  assert.equal(loc({ city: '', abbreviation: null, iso3: 'USA', jobLocation: '' }), 'USA');
  assert.equal(loc({}), null);
  assert.equal(applicantpro.parseDate('Nov 25, 2026'), '2026-11-25T00:00:00.000Z');
  assert.equal(applicantpro.parseDate('25-Nov-2026'), '2026-11-25T00:00:00.000Z');
  assert.equal(applicantpro.parseDate('soon'), null);
  assert.equal(applicantpro.parseDate(null), null);
  assert.equal(applicantpro.workplaceOf('Fully remote'), 'remote');
  assert.equal(applicantpro.workplaceOf('Work from home flexibility'), 'hybrid');
  assert.equal(applicantpro.workplaceOf('Onsite'), 'onsite');
  assert.equal(applicantpro.workplaceOf(null), null);
  const row = (o) => applicantpro.toJob({ id: 1, title: 'x', ...o }, 'lyt');
  const hourly = row({ minSalary: '', maxSalary: '17.50', payTypeFrame: 'per hour' });
  assert.deepEqual([hourly.salary_min, hourly.salary_max, hourly.salary_interval], [null, 17.5, 'hour']);
  const other = row({ minSalary: '1,500', maxSalary: '3,000', payTypeFrame: 'other' });
  assert.deepEqual([other.salary_min, other.salary_max, other.salary_currency, other.salary_interval], [1500, 3000, 'USD', null]);
  assert.equal(row({ parentTitle: 'Sales', orgTitle: 'West &amp; Central' }).department, 'Sales - West & Central');
});

test('applicantpro: the text is the description plus the benefits line; a posting page gives its JSON-LD text', () => {
  assert.equal(applicantpro.detailDescription(null), null);
  assert.equal(applicantpro.detailDescription({ description: ' ', benefits: '' }), null);
  assert.equal(applicantpro.detailDescription({ description: '<p>Do the work.</p>', benefits: '401k & PTO' }),
    '<p>Do the work.</p>\n<p><strong>Benefits:</strong> 401k &amp; PTO</p>');
  assert.match(applicantpro.pageDescription(JOB_PAGE), /^<p style=[\s\S]*Job Title:/);
  assert.equal(applicantpro.pageDescription('<html><body>nothing</body></html>'), null);
});

test('applicantpro: fetchJobs reads the board page, the list, then each posting', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    const u = String(url).replace('https://lyt.applicantpro.com', '');
    seen.push(decodeURIComponent(u));
    if (u === '/jobs/') return html(BOARD);
    if (/^\/core\/jobs\/19903\?getParams=/.test(u)) return json(LIST);
    if (u === '/core/jobs/19903/4195801/job-details') return json(DETAILS);
    if (u === '/core/jobs/19903/4158903/job-details') return html(PHP_ERROR); // 200, not JSON
    if (u === '/core/jobs/19903/4223996/job-details') return html('gone', 404);
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await applicantpro.fetchJobs('https://lyt.applicantpro.com/jobs/');
  assert.deepEqual(seen, ['/jobs/', '/core/jobs/19903?getParams={"isInternal":0}', '/core/jobs/19903/4195801/job-details',
    '/core/jobs/19903/4158903/job-details', '/core/jobs/19903/4223996/job-details']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['applicantpro_4195801', 'applicantpro_4158903', 'applicantpro_4223996']);
  assert.match(jobs[0].description, /Job Title:/);
  // The postings that would not load keep their list row.
  assert.deepEqual([jobs[1].title, jobs[1].description, jobs[2].description], ['Senior Account Executive, Western Region', null, null]);
  assert.deepEqual(meta, { companyName: 'LYT', logoUrl: 'https://lyt.applicantpro.com/images/4/19903/20260616154025-LYT_logoFB.jpg', capped: false });
});

test('applicantpro: a list shorter than its own count is reported as capped', async (t) => {
  t.mock.method(global, 'fetch', async (url) => {
    if (/\/jobs\/$/.test(url)) return html(BOARD);
    if (/getParams=/.test(url)) return json({ ...LIST, data: { ...LIST.data, jobCount: 250 } });
    return json(DETAILS);
  });
  const { jobs, meta } = await applicantpro.fetchJobs('lyt');
  assert.equal(jobs.length, 3);
  assert.equal(meta.capped, true);
  // job-details that answers for another posting is not this posting's text.
  assert.deepEqual(jobs.map((j) => Boolean(j.description)), [true, false, false]);
});

test('applicantpro: an unknown board (302 to /notset.php) is permanent; a strange page or a broken list is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html('', 302, { location: 'http://zz-no-such-board.applicantpro.com/notset.php?zz-no-such-board&root=4' }));
  await assert.rejects(applicantpro.fetchJobs('zz-no-such-board'), (e) => /HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(applicantpro.fetchJobs('lyt'), (e) => /unexpected page \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/\/jobs\/$/.test(url) ? html(BOARD) : html(PHP_ERROR)));
  await assert.rejects(applicantpro.fetchJobs('lyt'), (e) => /unexpected answer \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => { throw new Error('socket hang up'); });
  await assert.rejects(applicantpro.fetchJobs('lyt'), (e) => /network error \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('applicantpro: fetchDescription reads the posting page, and skips a posting that is gone', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url));
    if (/\/jobs\/4195801$/.test(url)) return html(JOB_PAGE);
    return html('gone', 404);
  });
  assert.match(await applicantpro.fetchDescription('https://lyt.applicantpro.com/jobs/4195801'), /Job Title:/);
  assert.equal(await applicantpro.fetchDescription('https://lyt.applicantpro.com/jobs/1'), 'SKIP');
  assert.equal(await applicantpro.fetchDescription('https://www.applicantpro.com/jobs/1'), 'SKIP');
  assert.equal(await applicantpro.fetchDescription('https://example.com/jobs/1'), 'SKIP');
  assert.deepEqual(seen, ['https://lyt.applicantpro.com/jobs/4195801', 'https://lyt.applicantpro.com/jobs/1']);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('busy', 503));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = assert.rejects(applicantpro.fetchDescription('https://lyt.applicantpro.com/jobs/4195801'), /HTTP 503 \(retry\)/);
  for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(15000); }
  await p;
});
