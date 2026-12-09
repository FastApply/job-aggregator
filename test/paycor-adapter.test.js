'use strict';
/** Paycor Recruiting: the offline parts, fixtures trimmed from live pages 2026-12-08 (TEMPO Employment Services, a titles-only board, an empty board). */
process.env.PAYCOR_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const paycor = require('../src/adapters/paycor');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('paycor-list.html');
const TITLES = fixture('paycor-list-titles.html');
const EMPTY = fixture('paycor-empty.html');
const JOB = fixture('paycor-job.html');
const GONE = fixture('paycor-job-gone.html');
const TEMPO = '8a7883d07ed6004a017f221b5e372ec2';

const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

test('paycor: the slug is the clientId, from a bare id, a career page, a posting URL or an old Newton link', () => {
  assert.equal(paycor.slugOf(TEMPO.toUpperCase()), TEMPO);
  assert.equal(paycor.slugOf(`https://recruitingbypaycor.com/career/CareerHome.action?clientId=${TEMPO}`), TEMPO);
  assert.equal(paycor.slugOf(`https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=${TEMPO}&id=8a7887a1a150293901a15490d7913b69&source=&lang=en`), TEMPO);
  assert.equal(paycor.slugOf(`http://newton.newtonsoftware.com/career/CareerHome.action?clientId=${TEMPO}`), TEMPO);
  assert.equal(paycor.careerUrl(TEMPO), `https://recruitingbypaycor.com/career/CareerHome.action?clientId=${TEMPO}`);
  assert.throws(() => paycor.slugOf('tempo'), /HTTP 404/);
  assert.throws(() => paycor.slugOf(TEMPO.slice(1)), /HTTP 404/);
  assert.throws(() => paycor.slugOf('https://recruitingbypaycor.com/career/CareerHome.action'), /HTTP 404/);
  assert.throws(() => paycor.slugOf(`https://example.com/?clientId=${TEMPO}`), /HTTP 404/);
});

test('paycor: the grouped layout gives each posting its department (the group) and place', () => {
  assert.deepEqual(paycor.parseListPage(LIST), [
    { id: '8a7887a1a150293901a15490d7913b69', title: 'Executive Director', department: 'Administrative/Clerical', location: 'Fort Kent, ME' },
    { id: '8a78859fa1ccddd201a1f57d51fc1e13', title: 'Administrative Assistant', department: 'Administrative/Clerical', location: 'Presque Isle, ME' },
    { id: '8a78859ea2397f1201a251381f953897', title: 'HVAC Technician', department: 'General Labor', location: 'Caribou, ME' },
  ]);
  assert.deepEqual(paycor.boardMeta(LIST), { companyName: 'TEMPO Employment Services', logoUrl: null });
  // Grouped the other way round, the column heads say so.
  const swapped = LIST.replace(/<a>Department<\/a>/, '<a>LOCATION_HEAD</a>').replace(/<a>Location<\/a>/, '<a>Department</a>').replace('LOCATION_HEAD', 'Location');
  assert.deepEqual(paycor.parseListPage(swapped)[0], { id: '8a7887a1a150293901a15490d7913b69', title: 'Executive Director', department: 'Fort Kent, ME', location: 'Administrative/Clerical' });
});

test('paycor: the titles-only layout gives the title and nothing else', () => {
  assert.deepEqual(paycor.parseListPage(TITLES), [
    { id: '8a78824755ed376d0155ef53f3421511', title: 'Assistant Swim Coach - 2026/2027 Season (Part-time)', department: null, location: null },
    { id: '8a78859e90f72bf30190ffffa5bc7a4c', title: 'Diverse Abilities Swim Instructors (Part-time)', department: null, location: null },
  ]);
  assert.equal(paycor.boardMeta(TITLES).companyName, null);
  assert.equal(paycor.boardMeta('<title>Company Name</title>').companyName, null);
  assert.equal(paycor.boardMeta("<title>Careers | Baptist Children's Home</title>").companyName, "Baptist Children's Home");
});

test('paycor: an empty board says so; a page without the job table is not a list', () => {
  assert.deepEqual(paycor.parseListPage(EMPTY), []);
  assert.equal(paycor.isListPage(EMPTY), true);
  assert.equal(paycor.isEmptyBoard(EMPTY), true);
  assert.equal(paycor.isEmptyBoard(LIST), false);
  assert.equal(paycor.isListPage('<html><body>The Newt Strikes Again!</body></html>'), false);
});

test('paycor: a posting page gives the text, place, job number and pay', () => {
  const p = paycor.parseJobPage(JOB);
  assert.deepEqual([p.gone, p.title, p.location, p.jobNumber, p.payRange], [false, 'Executive Director', 'Fort Kent, ME', '1492', '$35,000 - $40,000 per year']);
  assert.match(p.description, /^<div><b[^>]*>Executive Director<\/b><\/div>/);
  assert.match(p.description, /<\/ul>$/);
  assert.doesNotMatch(p.description, /Apply for this Position|Pay Range:/);
  const j = paycor.toJob(paycor.parseListPage(LIST)[0], TEMPO, p);
  assert.equal(j.external_id, 'paycor_8a7887a1a150293901a15490d7913b69');
  assert.equal(j.title, 'Executive Director');
  assert.equal(j.department, 'Administrative/Clerical');
  assert.equal(j.location, 'Fort Kent, ME');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [35000, 40000, 'USD', 'year']);
  assert.equal(j.url, `https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=${TEMPO}&id=8a7887a1a150293901a15490d7913b69`);
  assert.equal(j.posted_at, null);
  assert.equal(j.description, p.description);
  assert.deepEqual(j.raw_data, { id: '8a7887a1a150293901a15490d7913b69', clientId: TEMPO, job_number: '1492', pay_range: '$35,000 - $40,000 per year' });
  // No posting page read: the list row stands on its own.
  const bare = paycor.toJob(paycor.parseListPage(TITLES)[0], TEMPO, null);
  assert.deepEqual([bare.title, bare.location, bare.description, bare.salary_min], ['Assistant Swim Coach - 2026/2027 Season (Part-time)', null, null, null]);
});

test('paycor: a closed posting answers 200 "no longer active"', () => {
  const p = paycor.parseJobPage(GONE);
  assert.deepEqual([p.gone, p.description, p.title], [true, null, null]);
});

test('paycor: pay ranges', () => {
  assert.deepEqual(paycor.parsePay('$18.50 - $22.00 per hour'), { min: 18.5, max: 22, currency: 'USD', interval: 'hour' });
  assert.deepEqual(paycor.parsePay('$52,000 per year'), { min: 52000, max: 52000, currency: 'USD', interval: 'year' });
  assert.deepEqual(paycor.parsePay('$20 - $25'), { min: 20, max: 25, currency: 'USD', interval: null });
  assert.deepEqual(paycor.parsePay(null), { min: null, max: null, currency: null, interval: null });
});

test('paycor: fetchJobs reads the career page, then each posting', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url).replace('https://recruitingbypaycor.com/career/', ''));
    if (/CareerHome\.action/.test(url)) return html(LIST);
    if (/id=8a78859fa1ccddd201a1f57d51fc1e13/.test(url)) return html(GONE);
    if (/id=8a78859ea2397f1201a251381f953897/.test(url)) return html('oops', 500);
    return html(JOB);
  });
  t.mock.method(global, 'setTimeout', (fn) => { fn(); return 0; }); // no backoff waits on the 500
  const { jobs, meta } = await paycor.fetchJobs(TEMPO);
  assert.equal(seen[0], `CareerHome.action?clientId=${TEMPO}`);
  assert.equal(seen[1], `JobIntroduction.action?clientId=${TEMPO}&id=8a7887a1a150293901a15490d7913b69`);
  assert.deepEqual(jobs.map((j) => j.external_id), ['paycor_8a7887a1a150293901a15490d7913b69', 'paycor_8a78859fa1ccddd201a1f57d51fc1e13', 'paycor_8a78859ea2397f1201a251381f953897']);
  assert.match(jobs[0].description, /Executive Director/);
  // A posting that would not load keeps its list row.
  assert.deepEqual([jobs[1].title, jobs[1].location, jobs[1].description], ['Administrative Assistant', 'Presque Isle, ME', null]);
  assert.deepEqual([jobs[2].title, jobs[2].description], ['HVAC Technician', null]);
  assert.deepEqual(meta, { companyName: 'TEMPO Employment Services', logoUrl: null, capped: false });
});

test('paycor: an empty board is no jobs; an unknown clientId is 404; a strange page is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html(EMPTY));
  assert.deepEqual((await paycor.fetchJobs(TEMPO)).jobs, []);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('The Newt Strikes Again!', 404));
  await assert.rejects(paycor.fetchJobs(TEMPO), /Paycor HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(paycor.fetchJobs(TEMPO), (e) => /unexpected page \(retry\)/.test(e.message) && !/404/.test(e.message));
  t.mock.restoreAll();
  // The job table with neither postings nor the empty notice: an unread layout, not an empty board.
  t.mock.method(global, 'fetch', async () => html('<table id="gnewtonCareerHome"><tr><td>Something new</td></tr></table>'));
  await assert.rejects(paycor.fetchJobs(TEMPO), /\(retry\)/);
});

test('paycor: fetchDescription gives the text, or SKIP for a posting that is gone', async (t) => {
  const url = `https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=${TEMPO}&id=8a7887a1a150293901a15490d7913b69&source=&lang=en`;
  t.mock.method(global, 'fetch', async () => html(JOB));
  assert.match(await paycor.fetchDescription(url), /Executive Director/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html(GONE));
  assert.equal(await paycor.fetchDescription(url), 'SKIP');
  assert.equal(await paycor.fetchDescription('https://example.com/job/1'), 'SKIP');
});
