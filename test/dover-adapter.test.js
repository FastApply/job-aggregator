'use strict';
/** Dover: the offline parts. Fixtures are live API answers of 2026-12-08 (Belfry, New Purpose Recruitment), trimmed. */
process.env.DOVER_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const dover = require('../src/adapters/dover');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const BOARD = fixture('dover-careers-page.json');
const LIST = fixture('dover-jobs.json');
const JOB = fixture('dover-job.json');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const API = 'https://jobs.dover.com/api/v1';

test('dover: the slug is the careers-page path, lower case, from a bare name or any board or posting URL', () => {
  assert.equal(dover.slugOf('Lattica'), 'lattica');
  assert.equal(dover.slugOf('https://jobs.dover.com/belfry'), 'belfry');
  assert.equal(dover.slugOf('https://jobs.dover.com/Belfry/c9edac68-6a11-49f0-bc9d-e202a897f438?src=app'), 'belfry');
  assert.equal(dover.slugOf('https://app.dover.com/apply/belfry/c9edac68-6a11-49f0-bc9d-e202a897f438'), 'belfry');
  assert.equal(dover.slugOf('https://app.dover.com/jobs/belfry'), 'belfry');
  assert.equal(dover.careerUrl('belfry'), 'https://jobs.dover.com/belfry');
  assert.throws(() => dover.slugOf('https://jobs.dover.com/api/v1/x'), /HTTP 404/);
  assert.throws(() => dover.slugOf('bad slug!'), /HTTP 404/);
  assert.equal(dover.jobIdOf('https://jobs.dover.com/belfry/c9edac68-6a11-49f0-bc9d-e202a897f438'), 'c9edac68-6a11-49f0-bc9d-e202a897f438');
  assert.equal(dover.jobIdOf('https://app.dover.com/apply/belfry/C9EDAC68-6a11-49f0-bc9d-e202a897f438?x=1'), 'c9edac68-6a11-49f0-bc9d-e202a897f438');
  assert.equal(dover.jobIdOf('https://jobs.dover.com/belfry'), null);
});

test('dover: a list row with its posting becomes a job with HTML text, pay and date', () => {
  const row = { id: JOB.id, title: JOB.title, locations: JOB.locations, workplace_type: JOB.workplace_type };
  const j = dover.toJob(row, 'belfry', JOB);
  assert.equal(j.external_id, 'dover_c9edac68-6a11-49f0-bc9d-e202a897f438');
  assert.equal(j.title, 'Enterprise Account Executive');
  assert.equal(j.location, 'New York, NY / Austin, TX');
  assert.equal(j.workplace_type, 'hybrid');
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [250000, 350000, 'USD', 'year']);
  assert.equal(j.url, 'https://jobs.dover.com/belfry/c9edac68-6a11-49f0-bc9d-e202a897f438');
  assert.equal(j.posted_at, '2026-11-02T17:14:47.069260Z');
  assert.equal(j.description.length, 4101);
  assert.match(j.description, /^<p><strong>About Belfry<\/strong><\/p>/);
  // Pay the employer does not share stays out, as on the page.
  const hidden = dover.toJob(row, 'belfry', { ...JOB, compensation: { ...JOB.compensation, open_to_sharing_comp: false } });
  assert.deepEqual([hidden.salary_min, hidden.salary_max, hidden.salary_currency, hidden.salary_interval], [null, null, null, null]);
  const hourly = dover.toJob(row, 'belfry', { ...JOB, compensation: { lower_bound: 20, upper_bound: 30, currency_code: 'USD', salary_range_type: 'HOURLY', employment_type: 'INTERNSHIP', open_to_sharing_comp: true } });
  assert.deepEqual([hourly.salary_min, hourly.salary_max, hourly.salary_interval, hourly.employment_type], [20, 30, 'hour', 'Internship']);
});

test('dover: a row whose posting was not read stands on its own; the text falls back to get_job_description', () => {
  const bare = dover.toJob(LIST.results[0], 'new-purpose-recruitment-services', null);
  assert.deepEqual([bare.external_id, bare.title, bare.location, bare.workplace_type, bare.description, bare.posted_at, bare.salary_min],
    ['dover_1a097ec4-7302-41f2-9fa9-84304e1dda3c', 'Clinical Support', 'Madison, WI', 'onsite', null, null, null]);
  assert.equal(dover.toJob(LIST.results[0], 's', { user_provided_description: '  ' }, '<p>From the other endpoint</p>').description, '<p>From the other endpoint</p>');
  assert.equal(dover.descriptionOf({ user_provided_description: '', user_facing_description: '<p>Published text</p>', generated_description: { ai_generated: [] } }), '<p>Published text</p>');
  assert.equal(dover.descriptionOf({ user_provided_description: null, user_facing_description: null }), null);
  // The primary place leads; a remote row reads as remote.
  assert.equal(dover.rowLocation([{ name: 'Austin, TX', is_primary: false }, { name: 'New York, NY', is_primary: true }, { name: 'Austin, TX' }]), 'New York, NY / Austin, TX');
  const remote = dover.toJob({ id: 'r', title: 'R', workplace_type: 'REMOTE', locations: [{ location_type: 'REMOTE', name: 'United States', is_primary: true }] }, 's', null);
  assert.deepEqual([remote.location, remote.workplace_type], ['United States', 'remote']);
});

test('dover: fetchJobs resolves the board, follows `next`, then reads each posting', async (t) => {
  const seen = [];
  const page2 = { count: 3, next: null, previous: null, results: [{ ...LIST.results[0], id: JOB.id, title: JOB.title, locations: JOB.locations, workplace_type: 'HYBRID' }, { ...LIST.results[1], id: 'sample-1', is_sample: true }] };
  t.mock.method(global, 'fetch', async (url) => {
    const u = String(url).replace(API, '');
    seen.push(u);
    if (u === '/careers-page-slug/belfry') return json(BOARD);
    if (u === `/careers-page/${BOARD.id}/jobs?limit=100`) return json({ ...LIST, next: `${API}/careers-page/${BOARD.id}/jobs?limit=100&offset=100` });
    if (u === `/careers-page/${BOARD.id}/jobs?limit=100&offset=100`) return json(page2);
    if (u === `/inbound/application-portal-job/${JOB.id}`) return json(JOB);
    if (u === `/inbound/application-portal-job/${LIST.results[0].id}`) return json({ detail: 'Not found.' }, 404);
    if (u === `/inbound/application-portal-job/${LIST.results[1].id}`) return json({ ...JOB, id: LIST.results[1].id, title: 'Estimator', user_provided_description: '', compensation: null });
    if (u === `/jobs/${LIST.results[1].id}/get_job_description`) return json({ user_provided_description: null, user_facing_description: '<p>Estimator text from Dover</p>' });
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await dover.fetchJobs('Belfry');
  assert.deepEqual(seen.slice(0, 3), ['/careers-page-slug/belfry', `/careers-page/${BOARD.id}/jobs?limit=100`, `/careers-page/${BOARD.id}/jobs?limit=100&offset=100`]);
  assert.equal(seen.length, 7);
  // The sample row is left out.
  assert.deepEqual(jobs.map((j) => j.title), ['Clinical Support', 'Estimator', 'Enterprise Account Executive']);
  // The posting that would not load keeps its list row.
  assert.deepEqual([jobs[0].location, jobs[0].description], ['Madison, WI', null]);
  assert.equal(jobs[1].description, '<p>Estimator text from Dover</p>');
  assert.equal(jobs[2].description.length, 4101);
  assert.equal(jobs[2].url, `https://jobs.dover.com/belfry/${JOB.id}`);
  assert.deepEqual(meta, { companyName: 'Belfry', logoUrl: BOARD.logo, capped: false });
});

test('dover: an unknown board is permanent; an empty board is no jobs; a strange answer is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => json({ detail: 'Not found.' }, 404));
  await assert.rejects(dover.fetchJobs('zz-no-such-board'), (e) => /^Dover HTTP 404/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/careers-page-slug/.test(url) ? json(BOARD) : json({ count: 0, next: null, previous: null, results: [] })));
  assert.deepEqual((await dover.fetchJobs('belfry')).jobs, []);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/careers-page-slug/.test(url) ? json(BOARD) : json({ detail: 'Not found.' }, 404)));
  await assert.rejects(dover.fetchJobs('belfry'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/careers-page-slug/.test(url) ? json(BOARD) : json({ hello: 'world' })));
  await assert.rejects(dover.fetchJobs('belfry'), (e) => /unexpected answer \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => new Response('<html>blocked</html>', { status: 403 }));
  await assert.rejects(dover.fetchJobs('belfry'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('dover: fetchDescription gives the posting HTML, SKIP for a gone or closed posting or a foreign URL', async (t) => {
  t.mock.method(global, 'fetch', async (url) => {
    if (String(url).endsWith(`/inbound/application-portal-job/${JOB.id}`)) return json(JOB);
    if (/11111111-1111-1111-1111-111111111111/.test(url)) return json({ ...JOB, active: false });
    return json({ detail: 'Not found.' }, 404);
  });
  assert.match(await dover.fetchDescription(`https://jobs.dover.com/belfry/${JOB.id}`), /^<p><strong>About Belfry/);
  assert.equal(await dover.fetchDescription('https://jobs.dover.com/belfry/11111111-1111-1111-1111-111111111111'), 'SKIP');
  assert.equal(await dover.fetchDescription('https://jobs.dover.com/belfry/00000000-0000-0000-0000-000000000000'), 'SKIP');
  assert.equal(await dover.fetchDescription('https://jobs.dover.com/belfry'), 'SKIP');
});
