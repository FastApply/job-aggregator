'use strict';
/**
 * Deel: the offline parts. Fixtures cut from live pages 2026-12-08 (Qubitra board, a Deel posting,
 * the two "not found" pages, the APMC sitemap): the title, JSON-LD and flight scripts kept as
 * served, the rest of the markup dropped.
 */
process.env.DEEL_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const deel = require('../src/adapters/deel');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD = fixture('deel-board.html');
const JOB = fixture('deel-job.html');
const BOARD_404 = fixture('deel-board-not-found.html');
const JOB_404 = fixture('deel-job-not-found.html');
const SITEMAP = fixture('deel-sitemap.xml');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

test('deel: the slug is the board path, from a bare name, a board URL (old or new form) or a posting URL', () => {
  // Case-sensitive both ways: GLI and klarna are boards, gli and Klarna are not.
  assert.equal(deel.slugOf('https://jobs.deel.com/GLI'), 'GLI');
  assert.equal(deel.slugOf('zema.global'), 'zema.global');
  assert.equal(deel.slugOf('https://jobs.deel.com/job-boards/apmc-careers'), 'apmc-careers');
  assert.equal(deel.slugOf('https://jobs.deel.com/apmc-careers/job-details/dd9b9f69-d2bf-4d99-bf6c-0108aff9a203/overview'), 'apmc-careers');
  assert.equal(deel.slugOf('jobs.deel.com/job-boards/plp/job-details/abc'), 'plp');
  assert.equal(deel.careerUrl('klarna'), 'https://jobs.deel.com/klarna');
  assert.throws(() => deel.slugOf('https://jobs.deel.com/api/x'), /HTTP 404/);
  assert.throws(() => deel.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => deel.slugOf(''), /HTTP 404/);
});

test('deel: the flight payload is split into rows, text rows by their byte length', () => {
  const page = `<script>self.__next_f.push([1,${JSON.stringify('1:T9,<p>é</p>2:{"a":"$1"}\n3:"x"\n')}])</script>`;
  const rows = deel.flightRows(page);
  assert.deepEqual([...rows], [['1', '<p>é</p>'], ['2', '{"a":"$1"}'], ['3', '"x"']]);
});

test('deel: a board page gives every posting with its HTML text, department, place and type', () => {
  const b = deel.parseBoardPage(BOARD);
  assert.equal(b.settings.preferredOrganizationName, 'Qubitra');
  assert.equal(b.postings.length, 2);
  const jobs = b.postings.map((p) => deel.toJob(p, 'qubitra'));
  const j = jobs[0];
  assert.equal(j.external_id, 'deel_a70f5dcb-971d-491a-8ef2-88670d7369ff');
  assert.equal(j.title, 'Quantum Algorithms Scientist');
  // "Department" is the unset default, so the team stands in.
  assert.equal(j.department, 'Science');
  assert.equal(j.location, 'READING, United Kingdom');
  assert.equal(j.workplace_type, 'onsite');
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.url, 'https://jobs.deel.com/qubitra/job-details/a70f5dcb-971d-491a-8ef2-88670d7369ff/overview');
  assert.equal(j.posted_at, '2026-02-02T13:17:42.079Z');
  assert.equal(j.description.length, 9692);
  assert.match(j.description, /^<h2 class="mb-4">/);
  assert.match(j.description, /real-world impact<\/span><\/p>$/);
  assert.deepEqual([jobs[1].title, jobs[1].employment_type, jobs[1].department], ['Product Manager', 'Contract', 'Product']);
  assert.match(jobs[1].description, /^<h3 class="mb-4">Job Overview<\/h3>/);
});

test('deel: a posting page gives the same object, with pay when the employer shows it', () => {
  const p = deel.parseJobPage(JOB);
  const j = deel.toJob(p, 'deel');
  assert.equal(j.external_id, 'deel_8c6883db-c84e-4c75-ae99-d72d4fbf7cad');
  assert.equal(j.title, 'Account Executive, Mid-Market | Norway');
  assert.equal(j.location, 'Sweden / Norway');
  assert.equal(j.workplace_type, 'remote');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [120000, 160000, 'USD', 'year']);
  // "Org Department" is a default too.
  assert.equal(j.department, 'New Business Sales - EMEA - SMB|MM');
  assert.equal(j.description.length, 9098);
  assert.match(j.description, /^<p><strong>Who we are is what we do\.<\/strong><\/p>/);
  // Hidden pay stays hidden.
  const hidden = deel.toJob({ ...p, isCompensationVisible: false }, 'deel');
  assert.deepEqual([hidden.salary_min, hidden.salary_max, hidden.salary_currency], [null, null, null]);
  // The JSON-LD stands in when the flight payload cannot be read: same key, plain text.
  const ld = deel.toJobFromLd(deel.parsePosting(JOB), 'deel', p.id);
  assert.equal(ld.external_id, j.external_id);
  assert.deepEqual([ld.title, ld.location, ld.employment_type, ld.salary_min, ld.salary_max, ld.salary_interval], [j.title, 'Sweden / Norway', 'Full-time', 120000, 160000, 'year']);
  assert.match(ld.description, /^Who we are is what we do\./);
});

test('deel: places, remote boards and hourly or monthly pay', () => {
  const p = {
    id: 'x', title: 'T', isCompensationVisible: true,
    job: {
      jobLocations: [{ location: { name: 'Remote - US', country: { name: 'United States' } } }, { location: { name: 'Remote - Canada', country: { name: 'Canada' } } }],
      currentCompensation: { currencyIsoCode: 'USD', minAmount: 25, maxAmount: 35, periodSlug: 'hourly' },
      jobEmploymentTypes: [{ employmentType: { name: 'Part-time' } }, { employmentType: { name: 'Full-time' } }],
    },
  };
  const j = deel.toJob(p, 's');
  assert.deepEqual([j.location, j.workplace_type, j.employment_type, j.salary_min, j.salary_max, j.salary_interval, j.department, j.description, j.posted_at],
    ['Remote - US / Remote - Canada', 'remote', 'Part-time, Full-time', 25, 35, 'hour', null, null, null]);
});

test('deel: the "not found" pages and the sitemap are told apart', () => {
  assert.equal(deel.isBoardNotFound(BOARD_404), true);
  assert.equal(deel.isBoardNotFound(BOARD), false);
  assert.equal(deel.parseBoardPage(BOARD_404), null);
  assert.equal(deel.isJobNotFound(JOB_404), true);
  assert.equal(deel.isJobNotFound(JOB), false);
  assert.equal(deel.parseJobPage(JOB_404), null);
  const ids = deel.parseSitemap(SITEMAP);
  assert.equal(ids.length, 5);
  assert.equal(ids[0], 'dd9b9f69-d2bf-4d99-bf6c-0108aff9a203');
});

test('deel: fetchJobs reads a board in one request', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => { seen.push(String(url)); return html(BOARD); });
  const { jobs, meta } = await deel.fetchJobs('https://jobs.deel.com/job-boards/qubitra');
  assert.deepEqual(seen, ['https://jobs.deel.com/qubitra']);
  assert.deepEqual(jobs.map((j) => j.title), ['Quantum Algorithms Scientist', 'Product Manager']);
  assert.equal(meta.companyName, 'Qubitra');
  assert.match(meta.logoUrl, /^https:\/\/s3\.eu-west-1\.amazonaws\.com\/api-prod\.letsdeel\.com\/public\/ats\//);
  assert.equal(meta.capped, false);
});

test('deel: an unknown board is permanent; a page with no payload is retried, never an empty list', async (t) => {
  t.mock.method(global, 'fetch', async () => html(BOARD_404));
  await assert.rejects(deel.fetchJobs('zz-no-such-board'), (e) => /HTTP 404/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><head><title>Careers</title></head><body>Down for maintenance</body></html>'));
  await assert.rejects(deel.fetchJobs('qubitra'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 403));
  await assert.rejects(deel.fetchJobs('qubitra'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('deel: a board fronted by the employer own site is read through its sitemap and posting pages', async (t) => {
  const seen = [];
  const one = SITEMAP.replace(/apmc-careers/g, 'deel').replace(/dd9b9f69-d2bf-4d99-bf6c-0108aff9a203/, '8c6883db-c84e-4c75-ae99-d72d4fbf7cad');
  t.mock.method(global, 'fetch', async (url) => {
    const u = String(url).replace('https://jobs.deel.com', '');
    seen.push(u);
    if (u === '/deel') return html('', 301, { location: 'https://www.deel.com/careers/' });
    if (u === '/deel/sitemap.xml') return new Response(one, { status: 200, headers: { 'content-type': 'application/xml' } });
    if (u === '/deel/job-details/8c6883db-c84e-4c75-ae99-d72d4fbf7cad/overview') return html(JOB);
    return html(JOB_404);
  });
  const { jobs, meta } = await deel.fetchJobs('deel');
  assert.equal(seen.length, 7);
  assert.deepEqual(seen.slice(0, 3), ['/deel', '/deel/sitemap.xml', '/deel/job-details/8c6883db-c84e-4c75-ae99-d72d4fbf7cad/overview']);
  // The four postings that answer "Job Not Found" are gone, not an error.
  assert.deepEqual(jobs.map((j) => j.external_id), ['deel_8c6883db-c84e-4c75-ae99-d72d4fbf7cad']);
  assert.deepEqual([meta.companyName, meta.capped], ['Deel', false]);
  // No sitemap either: the board does not exist.
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/sitemap/.test(url) ? html('', 404) : html('', 301, { location: 'https://example.com/' })));
  await assert.rejects(deel.fetchJobs('gone'), (e) => permanent.test(e.message));
});

test('deel: fetchDescription gives the posting HTML, SKIP for a gone posting or a foreign URL', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/8c6883db/.test(url) ? html(JOB) : html(JOB_404)));
  const d = await deel.fetchDescription('https://jobs.deel.com/job-boards/deel/job-details/8c6883db-c84e-4c75-ae99-d72d4fbf7cad');
  assert.match(d, /^<p><strong>Who we are/);
  assert.equal(await deel.fetchDescription('https://jobs.deel.com/deel/job-details/00000000-0000-0000-0000-000000000000/overview'), 'SKIP');
  assert.equal(await deel.fetchDescription('https://example.com/x'), 'SKIP');
});
