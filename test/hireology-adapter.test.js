'use strict';
/** Hireology: the offline parts, fixtures trimmed from live pages 2026-12-08 (Sylvan Learning group board, /toyota legacy page). */
process.env.HIREOLOGY_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const hireology = require('../src/adapters/hireology');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('hireology-list.html');
const LIST_LAST = fixture('hireology-list-last.html');
const JOB = fixture('hireology-job.html');
const LEGACY = fixture('hireology-legacy.html');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

test('hireology: the slug is the first path segment, from a bare slug, a board URL or a posting URL', () => {
  assert.equal(hireology.slugOf('HilbishFord'), 'hilbishford');
  assert.equal(hireology.slugOf('https://careers.hireology.com/hilbishford'), 'hilbishford');
  assert.equal(hireology.slugOf('https://careers.hireology.com/sylvanlearning-raleighnc/72504/description?ref=career_site&ref_m=application'), 'sylvanlearning-raleighnc');
  assert.equal(hireology.slugOf('careers.hireology.com/sylvanlearning?page=2'), 'sylvanlearning');
  assert.equal(hireology.careerUrl('wernerkia'), 'https://careers.hireology.com/wernerkia');
  assert.throws(() => hireology.slugOf('https://careers.hireology.com/api/branding-logo/62d4e2e4'), /HTTP 404/);
  assert.throws(() => hireology.slugOf('https://hireology.com/privacy/'), /HTTP 404/);
  assert.throws(() => hireology.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => hireology.slugOf(''), /HTTP 404/);
});

test('hireology: a board page gives each card once, with the member organisation its link names', () => {
  assert.deepEqual(hireology.parseListPage(LIST), [
    { id: '72504', org: 'sylvanlearning-raleighnc', title: 'Teacher/Tutor', company: 'Sylvan Learning - Greater Raleigh Area', location: 'Knightdale, NC', type: 'Part Time', pay: '$15 – $17 an hour' },
    { id: '118629', org: 'sylvanlearning-raleighnc', title: 'Lead Teacher', company: 'Sylvan Learning - Greater Raleigh Area', location: '1241 S Main St, Wake Forest, NC', type: 'Part Time', pay: '$16 – $18 an hour' },
  ]);
  assert.deepEqual([hireology.hasNextPage(LIST), hireology.totalCount(LIST), hireology.isListPage(LIST)], [true, 163, true]);
  assert.deepEqual([hireology.hasNextPage(LIST_LAST), hireology.parseListPage(LIST_LAST).length], [false, 1]);
  assert.deepEqual(hireology.boardMeta(LIST), { companyName: 'Sylvan Learning - Corporate', logoUrl: 'https://careers.hireology.com/api/branding-logo/abbfaf65-76be-4aa8-94c0-a3fcd188c520' });
  assert.deepEqual([hireology.isListPage(LEGACY), hireology.isLegacyPage(LEGACY), hireology.isLegacyPage(LIST)], [false, true, false]);
  assert.equal(hireology.isListPage('<html><body>Down for maintenance</body></html>'), false);
});

test('hireology: a posting page JSON-LD becomes a job with HTML text, pay, date and the hiring organisation', () => {
  const [row] = hireology.parseListPage(LIST);
  const j = hireology.toJob(row, 'sylvanlearning', hireology.parsePosting(JOB));
  assert.equal(j.external_id, 'hireology_72504');
  assert.equal(j.title, 'Teacher/Tutor');
  assert.equal(j.location, 'Knightdale, NC, US');
  assert.equal(j.workplace_type, null);
  assert.equal(j.employment_type, 'Part-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [15, 17, 'USD', 'hour']);
  assert.equal(j.posted_at, '2025-06-26T20:17:52.910Z');
  // The link stays under the member organisation the board linked it to.
  assert.equal(j.url, 'https://careers.hireology.com/sylvanlearning-raleighnc/72504/description');
  assert.match(j.description, /^<p>Sylvan Learning Locations: Raleigh, Garner, Knightdale, Wake Forest<\/p>/);
  assert.deepEqual(j.raw_data, { id: '72504', slug: 'sylvanlearning', org_slug: 'sylvanlearning-raleighnc', hiring_company: 'Sylvan Learning - Greater Raleigh Area', address: 'Knightdale, NC' });
  const remote = hireology.toJob({ id: '1', org: 'mannixmarketing', title: 'PPC Specialist', company: null, location: 'Remote', type: 'Full Time', pay: null }, 'mannixmarketing',
    { jobLocationType: 'TELECOMMUTE', employmentType: 'FULL_TIME', baseSalary: { currency: 'USD', value: { minValue: 50000, maxValue: 70000, unitText: 'YEAR' } } });
  assert.deepEqual([remote.location, remote.workplace_type, remote.salary_min, remote.salary_max, remote.salary_interval], ['Remote', 'remote', 50000, 70000, 'year']);
  assert.equal(hireology.parsePosting('<html><title>Careers</title></html>'), null);
});

test('hireology: no posting page read, the card stands on its own, pay line included', () => {
  const [, row] = hireology.parseListPage(LIST);
  const j = hireology.toJob(row, 'sylvanlearning', null);
  assert.deepEqual([j.title, j.location, j.employment_type, j.description, j.posted_at], ['Lead Teacher', '1241 S Main St, Wake Forest, NC', 'Part Time', null, null]);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [16, 18, 'USD', 'hour']);
  assert.deepEqual(hireology.parsePay('$48,000 – $70,000 a year'), { min: 48000, max: 70000, currency: 'USD', interval: 'year' });
  assert.deepEqual(hireology.parsePay('$22.22 an hour'), { min: 22.22, max: 22.22, currency: 'USD', interval: 'hour' });
  // The Abbotsford, BC card on the last page.
  assert.deepEqual(hireology.parsePay(hireology.parseListPage(LIST_LAST)[0].pay), { min: 18, max: 19, currency: 'CAD', interval: 'hour' });
  assert.deepEqual(hireology.parsePay(null), { min: null, max: null, currency: null, interval: null });
});

test('hireology: fetchJobs walks the pager, then reads each posting under its own organisation', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url).replace('https://careers.hireology.com', ''));
    if (/\/sylvanlearning$/.test(url)) return html(LIST);
    if (/\/sylvanlearning\?page=2$/.test(url)) return html(LIST_LAST);
    if (/\/118629\/description$/.test(url)) return html('gone', 404);
    if (/\/description$/.test(url)) return html(JOB);
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await hireology.fetchJobs('https://careers.hireology.com/sylvanlearning');
  assert.deepEqual(seen, ['/sylvanlearning', '/sylvanlearning?page=2', '/sylvanlearning-raleighnc/72504/description',
    '/sylvanlearning-raleighnc/118629/description', '/sylvanlearning-abbotsfordbc/533057/description']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['hireology_72504', 'hireology_118629', 'hireology_533057']);
  // The posting that would not load keeps its card.
  assert.deepEqual([jobs[1].title, jobs[1].description, jobs[1].salary_min], ['Lead Teacher', null, 16]);
  assert.deepEqual(meta, { companyName: 'Sylvan Learning - Corporate', logoUrl: 'https://careers.hireology.com/api/branding-logo/abbfaf65-76be-4aa8-94c0-a3fcd188c520', capped: false });
});

test('hireology: a board that shrinks mid-read (a later page 404s) keeps what was read', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/\?page=2$/.test(url) ? html('', 404) : /\/description$/.test(url) ? html(JOB) : html(LIST)));
  const { jobs } = await hireology.fetchJobs('sylvanlearning');
  assert.deepEqual(jobs.map((j) => j.external_id), ['hireology_72504', 'hireology_118629']);
});

test('hireology: a board with no cards and "0 jobs found" is no jobs, not an error', async (t) => {
  const empty = LIST_LAST.replace(/<li data-qa-id="job-card"[\s\S]*?<\/li>/, '').replace('163 jobs found', '0 jobs found').replace(/<nav[\s\S]*?<\/nav>/, '');
  t.mock.method(global, 'fetch', async () => html(empty));
  const { jobs, meta } = await hireology.fetchJobs('sylvanlearning');
  assert.deepEqual(jobs, []);
  assert.equal(meta.companyName, 'Sylvan Learning - Corporate');
});

test('hireology: an unknown board is permanent; the legacy career site and strange pages are retried, never read as empty', async (t) => {
  t.mock.method(global, 'fetch', async () => html('<title>Page Not Found</title>', 404));
  await assert.rejects(hireology.fetchJobs('zznosuchboard'), (e) => permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html(LEGACY));
  await assert.rejects(hireology.fetchJobs('toyota'), (e) => /legacy career site.*\(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(hireology.fetchJobs('hilbishford'), (e) => /unexpected page \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  // Says it has jobs but none could be read off the page.
  t.mock.method(global, 'fetch', async () => html(LIST.replace(/<a\b[^>]*data-qa-id="job-card-title"[\s\S]*?<\/a>/g, '')));
  await assert.rejects(hireology.fetchJobs('sylvanlearning'), (e) => /unexpected page \(retry\)/.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 403));
  await assert.rejects(hireology.fetchJobs('hilbishford'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('hireology: fetchDescription gives the posting text, SKIP when it is gone, and throws on a passing fault', async (t) => {
  const url = 'https://careers.hireology.com/sylvanlearning-raleighnc/72504/description';
  t.mock.method(global, 'fetch', async () => html(JOB));
  assert.match(await hireology.fetchDescription(url), /^<p>Sylvan Learning Locations/);
  assert.equal(await hireology.fetchDescription('https://example.com/jobs/1'), 'SKIP');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 404));
  assert.equal(await hireology.fetchDescription(url), 'SKIP');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 403));
  await assert.rejects(hireology.fetchDescription(url), /\(retry\)/);
});
