'use strict';
/** Freshteam: the offline parts, fixtures trimmed from live pages 2026-12-08 (krazybee, anblicks-talent, saaslabs, thinkom). */
process.env.FRESHTEAM_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const freshteam = require('../src/adapters/freshteam');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('freshteam-list.html');
const CLASSIC = fixture('freshteam-list-classic.html');
const EMPTY = fixture('freshteam-empty.html');
const GONE = fixture('freshteam-gone.html');
const JOB = fixture('freshteam-job.html');
const JOB_CLASSIC = fixture('freshteam-job-classic.html');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

test('freshteam: the slug is the subdomain, from a bare name, a board URL or a posting URL', () => {
  assert.equal(freshteam.slugOf('KrazyBee'), 'krazybee');
  assert.equal(freshteam.slugOf('https://anblicks-talent.freshteam.com/jobs'), 'anblicks-talent');
  assert.equal(freshteam.slugOf('krazybee.freshteam.com/jobs/5AW7l-ytxQl9/executive-assistant'), 'krazybee');
  assert.equal(freshteam.careerUrl('krazybee'), 'https://krazybee.freshteam.com/jobs');
  assert.throws(() => freshteam.slugOf('www'), /HTTP 404/);
  assert.throws(() => freshteam.slugOf('https://www.freshteam.com/jobs'), /HTTP 404/);
  assert.throws(() => freshteam.slugOf('bad slug!'), /HTTP 404/);
});

test('freshteam: the current theme gives each posting once, with its role, branch and work type', () => {
  assert.deepEqual(freshteam.parseListPage(LIST), [
    { id: '5AW7l-ytxQl9', path: '/jobs/5AW7l-ytxQl9/executive-assistant', title: 'Executive Assistant', department: 'Administrative', location: 'Bengaluru, India', employment_type: 'Full Time', remote: false },
    { id: 'eUSGrD0dbQKn', path: '/jobs/eUSGrD0dbQKn/senior-admin-executive', title: 'Senior Admin Executive', department: 'Administrative', location: 'Bengaluru, India', employment_type: 'Full Time', remote: false },
    { id: 'jrN-FJFXaYVg', path: '/jobs/jrN-FJFXaYVg/business-analyst', title: 'Business Analyst', department: 'Analyst', location: 'Bengaluru, India', employment_type: 'Full Time', remote: false },
  ]);
});

test('freshteam: the classic theme repeats each link four times and is still read once', () => {
  assert.deepEqual(freshteam.parseListPage(CLASSIC), [
    { id: 'fK-rPFatiyeF', path: '/jobs/fK-rPFatiyeF/sales-manager', title: 'Sales Manager', department: 'Sales', location: 'Dallas, Texas', employment_type: 'Full Time', remote: false },
    { id: 'XaxHMWnLW5g6', path: '/jobs/XaxHMWnLW5g6/ui-developer-dallas-tx-remote', title: 'UI Developer-Dallas TX-Remote', department: 'Sales', location: 'Addison, Texas', employment_type: 'Contract', remote: false },
  ]);
});

test('freshteam: a remote posting is flagged and "Remote" is not kept as a place', () => {
  const row = (attrs, info) => `<div class="job-role-list"><a href="/jobs/S2S4K6Tr7GsR/assistant" class="heading" ${attrs}><div class="job-title">Assistant</div><div class="location-info">${info}<br/>Part Time</div></a></div>`;
  const withBranch = freshteam.parseListPage(row('data-portal-location="Lagos, Nigeria" data-portal-remote-location=true', 'Remote'))[0];
  assert.deepEqual([withBranch.location, withBranch.remote, withBranch.employment_type], ['Lagos, Nigeria', true, 'Part Time']);
  const bare = freshteam.parseListPage(row('', 'Remote'))[0];
  assert.deepEqual([bare.location, bare.remote], [null, true]);
  assert.equal(freshteam.toJob(bare, 'mhubenterprise', null).workplace_type, 'remote');
});

test('freshteam: empty board, missing account and a strange page are told apart', () => {
  assert.deepEqual(freshteam.parseListPage(EMPTY), []);
  assert.equal(freshteam.isListPage(EMPTY), true);
  assert.equal(freshteam.isGonePage(EMPTY), false);
  assert.equal(freshteam.isGonePage(GONE), true);
  assert.equal(freshteam.isGonePage(LIST), false);
  assert.equal(freshteam.isListPage('<html><body>Down for maintenance</body></html>'), false);
});

test('freshteam: a posting page JSON-LD becomes a job with HTML text, date and the employer name', () => {
  const p = freshteam.parsePosting(JOB);
  const j = freshteam.toJob(freshteam.parseListPage(LIST)[0], 'krazybee', p);
  assert.equal(j.external_id, 'freshteam_5AW7l-ytxQl9');
  assert.equal(j.title, 'Executive Assistant');
  assert.equal(j.department, 'Administrative');
  assert.equal(j.location, 'Bengaluru, India');
  assert.equal(j.employment_type, 'Full Time');
  assert.equal(j.workplace_type, null);
  assert.equal(j.posted_at, '2025-01-25T05:58:15.000Z');
  assert.equal(j.url, 'https://krazybee.freshteam.com/jobs/5AW7l-ytxQl9/executive-assistant');
  assert.match(j.description, /^<p dir="ltr">Our company’s on the lookout/);
  assert.match(j.description, /<strong>Responsibilities:<\/strong>/);
  assert.equal(freshteam.postingCompany(JOB, p), 'KreditBee');
  assert.equal(freshteam.postingCompany('', { hiringOrganization: { name: 'M&#39;Hub Enterprise' } }), "M'Hub Enterprise");
  // No posting page read: the list row stands on its own.
  const bare = freshteam.toJob(freshteam.parseListPage(LIST)[1], 'krazybee', null);
  assert.deepEqual([bare.title, bare.location, bare.description, bare.posted_at], ['Senior Admin Executive', 'Bengaluru, India', null, null]);
  // A row with no place takes the JSON-LD's.
  assert.equal(freshteam.toJob({ id: 'x1', path: '/jobs/x1/a', title: 'A', remote: false }, 'krazybee', p).location, 'Bengaluru, India');
});

test('freshteam: the classic theme has no JSON-LD, so text and employer are read off the page', () => {
  assert.equal(freshteam.parsePosting(JOB_CLASSIC), null);
  const d = freshteam.pageDescription(JOB_CLASSIC);
  assert.match(d, /^<div><p><strong/);
  assert.match(d, /Essential Duties And Responsibilities/);
  assert.match(d, /protected by applicable law/);
  assert.doesNotMatch(d, /Liquid error/);
  assert.equal(freshteam.postingCompany(JOB_CLASSIC, null), 'Anblicks');
  const j = freshteam.toJob(freshteam.parseListPage(CLASSIC)[1], 'anblicks-talent', null, d);
  assert.deepEqual([j.title, j.location, j.employment_type, j.description], ['UI Developer-Dallas TX-Remote', 'Addison, Texas', 'Contract', d]);
});

test('freshteam: dates read as UTC, junk as null', () => {
  assert.equal(freshteam.isoDate('2025-01-25 05:58:15 UTC'), '2025-01-25T05:58:15.000Z');
  assert.equal(freshteam.isoDate('not a date'), null);
  assert.equal(freshteam.isoDate(undefined), null);
});

test('freshteam: fetchJobs reads the board, then each posting', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url).replace('https://krazybee.freshteam.com', ''));
    if (/\/jobs$/.test(url)) return html(LIST);
    if (/\/jobs\/eUSGrD0dbQKn\//.test(url)) return html('gone', 404);
    if (/\/jobs\/jrN-FJFXaYVg\//.test(url)) return html(JOB_CLASSIC);
    return html(JOB);
  });
  const { jobs, meta } = await freshteam.fetchJobs('krazybee');
  assert.deepEqual(seen, ['/jobs', '/jobs/5AW7l-ytxQl9/executive-assistant', '/jobs/eUSGrD0dbQKn/senior-admin-executive', '/jobs/jrN-FJFXaYVg/business-analyst']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['freshteam_5AW7l-ytxQl9', 'freshteam_eUSGrD0dbQKn', 'freshteam_jrN-FJFXaYVg']);
  assert.equal(jobs[0].posted_at, '2025-01-25T05:58:15.000Z');
  // The posting that would not load keeps its list row.
  assert.deepEqual([jobs[1].title, jobs[1].description], ['Senior Admin Executive', null]);
  assert.match(jobs[2].description, /Essential Duties/);
  assert.deepEqual(meta, { companyName: 'KreditBee', logoUrl: null, capped: false });
});

test('freshteam: an empty board is no jobs; a missing account is 404; a 500 or strange page is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html(EMPTY));
  assert.deepEqual((await freshteam.fetchJobs('saaslabs')).jobs, []);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html(GONE));
  await assert.rejects(freshteam.fetchJobs('thinkom'), /Freshteam HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(freshteam.fetchJobs('krazybee'), (e) => /unexpected page \(retry\)/.test(e.message) && !/404/.test(e.message));
});

test('freshteam: fetchDescription gives the text, or SKIP for a posting that is gone', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/zzzz/.test(url) ? html('gone', 404) : html(JOB_CLASSIC)));
  assert.match(await freshteam.fetchDescription('https://anblicks-talent.freshteam.com/jobs/XaxHMWnLW5g6/ui-developer-dallas-tx-remote'), /Essential Duties/);
  assert.equal(await freshteam.fetchDescription('https://anblicks-talent.freshteam.com/jobs/zzzzzzzzzzzz/x'), 'SKIP');
  assert.equal(await freshteam.fetchDescription('https://example.com/jobs/1'), 'SKIP');
});
