'use strict';
/** HiringThing: the offline parts, fixtures trimmed from live pages 2026-12-08 (VisionSpark, Timberline Bank, HiringThing's own empty board). */
process.env.HIRINGTHING_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const hiringthing = require('../src/adapters/hiringthing');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD = fixture('hiringthing-board.html');
const EMPTY = fixture('hiringthing-empty.html');
const FEED = fixture('hiringthing-feed.xml');
const JOB = fixture('hiringthing-job.html');
const EMPTY_FEED = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>HiringThing Jobs</title><link>https://careers.hiringthing.com</link><description>Open positions at HiringThing</description></channel></rss>';

const page = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

test('hiringthing: the slug is the subdomain, or the whole host of a white-label board', () => {
  assert.equal(hiringthing.slugOf('Timberline-Bank'), 'timberline-bank');
  assert.equal(hiringthing.slugOf('https://visionspark1.hiringthing.com/job/1034018/coo-integrator-ht-1034018'), 'visionspark1');
  assert.equal(hiringthing.slugOf('careers.hiringthing.com'), 'careers');
  assert.equal(hiringthing.slugOf('https://bluestarpartners.rippling-ats.com/job/815861/x?src=1'), 'bluestarpartners.rippling-ats.com');
  assert.equal(hiringthing.slugOf('taipei-american-school.skoolspotrecruit.com'), 'taipei-american-school.skoolspotrecruit.com');
  assert.equal(hiringthing.careerUrl('timberline-bank'), 'https://timberline-bank.hiringthing.com/');
  assert.equal(hiringthing.careerUrl('bluestarpartners.rippling-ats.com'), 'https://bluestarpartners.rippling-ats.com/');
  assert.throws(() => hiringthing.slugOf('www'), /HTTP 404/);
  assert.throws(() => hiringthing.slugOf('https://www.hiringthing.com/pricing'), /HTTP 404/);
  assert.throws(() => hiringthing.slugOf('www.prismhr-hire.com'), /HTTP 404/);
  assert.throws(() => hiringthing.slugOf('hiringthing.com'), /HTTP 404/);
  assert.throws(() => hiringthing.slugOf('bad slug!'), /HTTP 404/);
});

test('hiringthing: the board page gives every posting with its place, pay and remote flag', () => {
  const b = hiringthing.parseBoard(BOARD);
  assert.deepEqual(b.rows, [
    { id: '1065211', path: '/job/1065211/coo-integrator-ht-1065211', title: 'COO / Integrator [HT-1065211]', location: 'Fredericksburg, VA', salary: { min: 140000, max: 160000, currency: 'USD', interval: 'year' }, remote: false, category: null },
    { id: '1073593', path: '/job/1073593/director-of-construction-operations-ht-1073593', title: 'Director of Construction Operations [HT-1073593]', location: 'Dallas, TX', salary: null, remote: false, category: null },
    { id: '1071897', path: '/job/1071897/sales-consultant-client-strategist-ht-1071897', title: 'Sales Consultant / Client Strategist [HT-1071897]', location: 'Remote - Worthington, OH', salary: null, remote: true, category: null },
  ]);
  assert.equal(b.companyName, 'VisionSpark');
  assert.equal(b.logoUrl, 'https://d161ew7sqkx7j0.cloudfront.net/public/images/logos/13696_8126_Primary___Full_Color_Transparent.png');
  assert.equal(hiringthing.isBoardPage(BOARD), true);
  assert.equal(hiringthing.isBoardPage(EMPTY), true);
  assert.deepEqual(hiringthing.parseBoard(EMPTY).rows, []);
  assert.equal(hiringthing.isBoardPage('<html><body>Down for maintenance</body></html>'), false);
});

test('hiringthing: the feed carries the full text of each posting', () => {
  const feed = hiringthing.parseFeed(FEED);
  assert.deepEqual([...feed.keys()].sort(), ['1065211', '1071897', '1073593']);
  const item = feed.get('1065211');
  assert.equal(item.title, 'COO / Integrator [HT-1065211]');
  assert.equal(item.url, 'https://visionspark1.hiringthing.com/job/1065211/coo-integrator-ht-1065211');
  assert.equal(item.location, 'Fredericksburg, VA');
  assert.equal(item.category, null);
  assert.match(item.description, /^<p><strong>FIRST LINE TECHNOLOGY<\/strong>/);
  assert.equal(hiringthing.isFeed(FEED), true);
  assert.equal(hiringthing.isFeed(EMPTY_FEED), true);
  assert.equal(hiringthing.parseFeed(EMPTY_FEED).size, 0);
  assert.equal(hiringthing.isFeed('<html></html>'), false);
  // A category and an escaped title, as Taipei American School's feed writes them.
  const one = hiringthing.parseFeed('<rss><channel><item><title>Nurse &amp; Aide</title><link>https://x.skoolspotrecruit.com/job/615463/nurse</link><description>cut…</description><category>Prospective Substitute</category><location>Taipei</location><media:description type="html"><![CDATA[<p>Full <b>text</b></p>]]></media:description></item></channel></rss>');
  assert.deepEqual(one.get('615463'), { title: 'Nurse & Aide', url: 'https://x.skoolspotrecruit.com/job/615463/nurse', location: 'Taipei', category: 'Prospective Substitute', description: '<p>Full <b>text</b></p>' });
});

test('hiringthing: a posting page carries the job object, read for its date', () => {
  const d = hiringthing.parseJobPage(JOB);
  assert.deepEqual([d.id, d.company_name, d.posted_at, d.remote], [1056286, 'Timberline Bank', '2026-09-08T14:55:18-06:00', false]);
  assert.deepEqual(hiringthing.parseSalary(d), { min: 58500, max: 155000, currency: 'USD', interval: 'year' });
  assert.equal(hiringthing.parseJobPage('<html></html>'), null);
  assert.equal(hiringthing.parseSalary({ minSalary: null, maxSalary: null, payFrequency: null }), null);
  assert.deepEqual(hiringthing.parseSalary({ minSalary: { amount: '18.00', currency: 'USD' }, maxSalary: null, payFrequency: 'hourly' }), { min: 18, max: 18, currency: 'USD', interval: 'hour' });
});

test('hiringthing: a row, its feed item and its page become one job', () => {
  const { rows } = hiringthing.parseBoard(BOARD);
  const feed = hiringthing.parseFeed(FEED);
  const j = hiringthing.toJob(rows[0], 'visionspark1', feed.get(rows[0].id), { posted_at: '2026-10-08T11:54:51-04:00', job_code: 'First Line Technology', company_id: 13696 });
  assert.equal(j.external_id, 'hiringthing_1065211');
  assert.equal(j.title, 'COO / Integrator [HT-1065211]');
  assert.equal(j.location, 'Fredericksburg, VA');
  assert.equal(j.workplace_type, null);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [140000, 160000, 'USD', 'year']);
  assert.match(j.description, /^<p><strong>FIRST LINE TECHNOLOGY/);
  assert.equal(j.url, 'https://visionspark1.hiringthing.com/job/1065211/coo-integrator-ht-1065211');
  assert.equal(j.posted_at, '2026-10-08T11:54:51-04:00');
  assert.deepEqual(j.raw_data, { id: '1065211', slug: 'visionspark1', job_code: 'First Line Technology', company_id: 13696 });
  const remote = hiringthing.toJob(rows[2], 'visionspark1', feed.get(rows[2].id));
  assert.deepEqual([remote.workplace_type, remote.location, remote.posted_at, remote.salary_min], ['remote', 'Remote - Worthington, OH', null, null]);
  // A white-label board keeps its own host in the posting URL; the page's job object fills what the row lacks.
  const wl = hiringthing.toJob({ id: '9', path: '/job/9/x' }, 'acme.prismhr-hire.com', null, hiringthing.parseJobPage(JOB));
  assert.equal(wl.url, 'https://acme.prismhr-hire.com/job/9/x');
  assert.deepEqual([wl.title, wl.location, wl.salary_min, wl.salary_interval], ['Business Banking Officer, Montrose', 'Montrose, CO', 58500, 'year']);
  assert.match(wl.description, /^<p><strong>Job Title:/);
});

test('hiringthing: fetchJobs reads the board, the feed, then each posting for its date', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url).replace('https://visionspark1.hiringthing.com', ''));
    if (/\.com\/$/.test(url)) return page(BOARD);
    if (/\/api\/rss\.xml$/.test(url)) return page(FEED);
    if (/\/job\/1073593\//.test(url)) return page('gone', 404);
    return page(JOB);
  });
  const { jobs, meta } = await hiringthing.fetchJobs('visionspark1');
  assert.deepEqual(seen, ['/', '/api/rss.xml', '/job/1065211/coo-integrator-ht-1065211', '/job/1073593/director-of-construction-operations-ht-1073593', '/job/1071897/sales-consultant-client-strategist-ht-1071897']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['hiringthing_1065211', 'hiringthing_1073593', 'hiringthing_1071897']);
  assert.equal(jobs[0].posted_at, '2026-09-08T14:55:18-06:00');
  // The posting whose page would not load is whole but for its date.
  assert.equal(jobs[1].posted_at, null);
  assert.match(jobs[1].description, /TRIARC CONSTRUCTION/);
  assert.equal(meta.companyName, 'VisionSpark');
  assert.equal(meta.capped, false);
});

test('hiringthing: an empty board is no jobs; an unknown board is a 404; a strange page is retried', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/rss\.xml$/.test(url) ? page(EMPTY_FEED) : page(EMPTY)));
  const { jobs, meta } = await hiringthing.fetchJobs('careers');
  assert.deepEqual(jobs, []);
  assert.equal(meta.companyName, 'HiringThing');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => page('', 302, { location: 'http://www.hiringthing.com/' }));
  await assert.rejects(hiringthing.fetchJobs('zz-no-such-board'), /HiringThing HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => page('', 302, { location: 'http://www.prismhr-hire.com/' }));
  await assert.rejects(hiringthing.fetchJobs('zz-no-such-board.prismhr-hire.com'), /HiringThing HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => page('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(hiringthing.fetchJobs('visionspark1'), /unexpected page \(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/rss\.xml$/.test(url) ? page('', 403) : page(BOARD)));
  await assert.rejects(hiringthing.fetchJobs('visionspark1'), /HTTP 403 \(retry\)/);
});

test('hiringthing: fetchDescription gives the posting text, or SKIP when the posting is gone', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/1056286/.test(url) ? page(JOB) : page('', 302, { location: '/' })));
  assert.match(await hiringthing.fetchDescription('https://timberline-bank.hiringthing.com/job/1056286/business-banking-officer-montrose'), /^<p><strong>Job Title:/);
  assert.equal(await hiringthing.fetchDescription('https://timberline-bank.hiringthing.com/job/1/x'), 'SKIP');
  assert.equal(await hiringthing.fetchDescription('https://timberline-bank.hiringthing.com/'), 'SKIP');
});
