'use strict';
/** GoHire: the offline parts, fixtures trimmed from live pages 2026-12-08 (Hydra Host, Jobhire LLC, Dealer Source LTD). */
process.env.GOHIRE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const gohire = require('../src/adapters/gohire');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('gohire-list.html');
const EMPTY = fixture('gohire-empty.html');
const JOB = fixture('gohire-job.html');
const OLD = fixture('gohire-job-no-jsonld.html');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const BOARD = 'https://jobs.gohire.io/hydra-host-uwnxgabz/';

test('gohire: the slug is the 8-character client hash, lowercased, from any spelling of the board', () => {
  assert.equal(gohire.slugOf('hydra-host-uwnxgabz'), 'uwnxgabz');
  assert.equal(gohire.slugOf('txlLuwUJ'), 'txlluwuj');
  assert.equal(gohire.slugOf('https://jobs.gohire.io/txlLuwUJ'), 'txlluwuj');
  assert.equal(gohire.slugOf('https://jobs.gohire.io/hydra-host-uwnxgabz/ai-qa-engineer-308801/?source=x'), 'uwnxgabz');
  assert.equal(gohire.slugOf('jobs.gohire.io/prospectiva-fsatgz6d/'), 'fsatgz6d');
  assert.equal(gohire.careerUrl('uwnxgabz'), 'https://jobs.gohire.io/uwnxgabz/');
  assert.throws(() => gohire.slugOf('acme'), /HTTP 404/);
  assert.throws(() => gohire.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => gohire.slugOf(''), /HTTP 404/);
});

test('gohire: a board page gives each posting with its place, remote/hybrid prefix and date', () => {
  assert.deepEqual(gohire.parseListPage(LIST), [
    { id: '309251', url: `${BOARD}trade-compliance-specialist-309251/`, title: 'Trade Compliance Specialist', location: 'Singapore', workplace: 'remote', posted: '2026-12-01' },
    { id: '309131', url: `${BOARD}support-engineer-gpu-infrastructure-309131/`, title: 'Support Engineer, GPU Infrastructure', location: 'Singapore, Singapore', workplace: 'hybrid', posted: '2026-12-01' },
    { id: '305021', url: `${BOARD}sr-ai-project-manager-305021/`, title: 'Sr. AI Project Manager', location: 'Singapore, Singapore', workplace: null, posted: '2026-10-22' },
  ]);
  assert.equal(gohire.pageCount(LIST), 2);
  assert.equal(gohire.pageCount(EMPTY), 1);
  assert.deepEqual(gohire.boardMeta(LIST), { companyName: 'Hydra Host', logoUrl: 'https://gohire-avatars.s3.amazonaws.com/company/19785_full.png' });
  assert.deepEqual(gohire.boardMeta(EMPTY), { companyName: 'Jobhire LLC', logoUrl: null });
  assert.equal(gohire.isBoardPage(LIST), true);
  assert.equal(gohire.isBoardPage(EMPTY), true);
  assert.equal(gohire.isEmptyBoard(EMPTY), true);
  assert.equal(gohire.isEmptyBoard(LIST), false);
  assert.equal(gohire.isBoardPage('<html><body>Down for maintenance</body></html>'), false);
});

test('gohire: row places and dates as GoHire writes them', () => {
  assert.deepEqual(gohire.rowPlace('Remote, United States'), { location: 'United States', workplace: 'remote' });
  assert.deepEqual(gohire.rowPlace('Remote, Remote , United States'), { location: 'United States', workplace: 'remote' });
  assert.deepEqual(gohire.rowPlace('Remote'), { location: null, workplace: 'remote' });
  assert.deepEqual(gohire.rowPlace('Lagos, Nigeria'), { location: 'Lagos, Nigeria', workplace: null });
  assert.equal(gohire.parseDate('Posted 1 December, 2026'), '2026-12-01');
  assert.equal(gohire.parseDate('September 30th, 2025'), '2025-09-30');
  assert.equal(gohire.parseDate('soon'), null);
  assert.deepEqual(gohire.parseSalary('90000 - 165000 SGD Per annum'), { min: 90000, max: 165000, currency: 'SGD', interval: 'year' });
  assert.deepEqual(gohire.parseSalary('40 - 45 USD Per hour'), { min: 40, max: 45, currency: 'USD', interval: 'hour' });
  assert.equal(gohire.parseSalary('TBD'), null);
  assert.equal(gohire.parseSalary('#80,000 - 100,000'), null);
});

test('gohire: a posting page JSON-LD becomes a job; the row keeps saying hybrid', () => {
  const [, row] = gohire.parseListPage(LIST);
  const j = gohire.toJob(row, 'uwnxgabz', gohire.parsePosting(JOB));
  assert.equal(j.external_id, 'gohire_309131');
  assert.equal(j.title, 'Support Engineer, GPU Infrastructure');
  assert.equal(j.location, 'Singapore'); // city, region and country all "Singapore"
  assert.equal(j.workplace_type, 'hybrid');
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [90000, 165000, 'SGD', 'year']);
  assert.equal(j.posted_at, '2026-12-01');
  assert.equal(j.url, `${BOARD}support-engineer-gpu-infrastructure-309131/`);
  assert.match(j.description, /^<p><strong>Support Engineer, GPU Infrastructure/);
  assert.deepEqual(j.raw_data, { id: '309131', slug: 'uwnxgabz', company: 'Hydra Host' });
  // TELECOMMUTE on a row with no prefix still reads remote; no posting page read leaves the row alone.
  const tele = gohire.toJob({ ...row, workplace: null }, 'uwnxgabz', { jobLocationType: 'TELECOMMUTE' });
  assert.equal(tele.workplace_type, 'remote');
  const bare = gohire.toJob(row, 'uwnxgabz', null);
  assert.deepEqual([bare.title, bare.location, bare.description, bare.salary_min, bare.posted_at], ['Support Engineer, GPU Infrastructure', 'Singapore, Singapore', null, null, '2026-12-01']);
});

test('gohire: an old posting has no JSON-LD, so its text, pay and type are read off the page', () => {
  assert.equal(gohire.parsePosting(OLD), null);
  const d = gohire.pageDetails(OLD);
  assert.match(d.description, /^<div><h3>Overview<\/h3>/);
  assert.match(d.description, /database management systems\.<\/li><\/ul><\/div>$/);
  assert.deepEqual([d.location, d.type, d.posted], ['New York, United States', 'Full-time', '2026-04-15']);
  const row = { id: '282298', url: 'https://jobs.gohire.io/dealer-source-ltd-txlluwuj/data-analyst-282298/', title: 'Data Analyst', location: 'New York, United States', workplace: null, posted: '2026-04-15' };
  const j = gohire.toJob(row, 'txlluwuj', null, d);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval, j.employment_type], [40, 45, 'USD', 'hour', 'Full-time']);
  assert.equal(j.description, d.description);
  assert.equal(j.workplace_type, null);
});

test('gohire: fetchJobs follows the hash redirect, posts for page 2, then reads each posting', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    seen.push(`${opts.method} ${String(url).replace('https://jobs.gohire.io', '')}${opts.body ? ` ${opts.body.split('&')[0]}` : ''}`);
    if (url === 'https://jobs.gohire.io/uwnxgabz/') return html('', 301, { location: BOARD });
    if (url === BOARD && opts.method === 'POST') return html(LIST.replace(/309251/g, '111111')); // one new row, two repeats
    if (url === BOARD) return html(LIST);
    if (/309131\/$/.test(url)) return html(JOB);
    if (/305021\/$/.test(url)) return html('gone', 404);
    return html(OLD);
  });
  const { jobs, meta } = await gohire.fetchJobs('hydra-host-uwNxgaBZ');
  assert.deepEqual(seen.slice(0, 3), ['GET /uwnxgabz/', 'GET /hydra-host-uwnxgabz/', 'POST /hydra-host-uwnxgabz/ page=2']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['gohire_309251', 'gohire_309131', 'gohire_305021', 'gohire_111111']);
  assert.equal(jobs[1].workplace_type, 'hybrid');
  assert.match(jobs[1].description, /GPU Infrastructure/);
  // The posting that would not load keeps its board row.
  assert.deepEqual([jobs[2].title, jobs[2].description, jobs[2].posted_at], ['Sr. AI Project Manager', null, '2026-10-22']);
  assert.deepEqual(meta, { companyName: 'Hydra Host', logoUrl: 'https://gohire-avatars.s3.amazonaws.com/company/19785_full.png', capped: false });
});

test('gohire: an empty board is no jobs; an unknown hash is a 404; a strange page is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html(EMPTY));
  const { jobs, meta } = await gohire.fetchJobs('sylmo5wq');
  assert.deepEqual(jobs, []);
  assert.equal(meta.companyName, 'Jobhire LLC');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('Page not found', 404));
  await assert.rejects(gohire.fetchJobs('zzzzzzzz'), /GoHire HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(gohire.fetchJobs('uwnxgabz'), /unexpected page \(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 302, { location: 'https://gohire.io/' }));
  await assert.rejects(gohire.fetchJobs('uwnxgabz'), /\(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => { throw new Error('socket hang up'); });
  await assert.rejects(gohire.fetchJobs('uwnxgabz'), /network error \(retry\)/);
});

test('gohire: fetchDescription gives the posting text, or SKIP when the posting is gone', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/282298/.test(url) ? html(OLD) : html('gone', 404)));
  assert.match(await gohire.fetchDescription('https://jobs.gohire.io/dealer-source-ltd-txlluwuj/data-analyst-282298/'), /^<div><h3>Overview/);
  assert.equal(await gohire.fetchDescription('https://jobs.gohire.io/dealer-source-ltd-txlluwuj/data-analyst-1/'), 'SKIP');
  assert.equal(await gohire.fetchDescription('https://example.com/x-1/'), 'SKIP');
});
