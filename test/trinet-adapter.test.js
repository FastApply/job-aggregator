'use strict';
/** TriNet Hire: the offline parts, fixtures trimmed from live pages 2026-12-08 (IONNA, Curative, Synop). */
process.env.TRINET_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const trinet = require('../src/adapters/trinet');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('trinet-list.html');
const EMBED = fixture('trinet-embed.html');
const EMPTY = fixture('trinet-empty.html');
const JOB = fixture('trinet-job.html');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

test('trinet: the slug is the "{id}-{name}" path segment, from a bare slug, a board URL or a posting URL', () => {
  assert.equal(trinet.slugOf('324552-ionna-llc'), '324552-ionna-llc');
  assert.equal(trinet.slugOf('https://app.trinethire.com/companies/324552-ionna-llc/jobs'), '324552-ionna-llc');
  assert.equal(trinet.slugOf('https://app.trinethire.com/companies/324552-ionna-llc/jobs/122389-field-service-engineer-orlando-fl?source=Our+Job+Board'), '324552-ionna-llc');
  assert.equal(trinet.slugOf('app.trinethire.com/companies/215203-synop-inc/jobs/embed'), '215203-synop-inc');
  assert.equal(trinet.slugOf('18475'), '18475'); // TriNet reads only the number
  assert.equal(trinet.careerUrl('34201-aday'), 'https://app.trinethire.com/companies/34201-aday/jobs');
  assert.throws(() => trinet.slugOf('ionna-llc'), /HTTP 404/);
  assert.throws(() => trinet.slugOf('https://app.trinethire.com/privacy'), /HTTP 404/);
  assert.throws(() => trinet.slugOf(''), /HTTP 404/);
});

test('trinet: the career page gives each posting once, with its type and location label', () => {
  assert.deepEqual(trinet.parseListPage(LIST), [
    { id: '127117', path: '127117-senior-director-of-construction-commissioning', title: 'Senior Director of Construction & Commissioning', type: 'Full-time', location: 'Remote' },
    { id: '126140', path: '126140-field-service-coordinator', title: 'Field Service Coordinator', type: 'Full-time', location: 'IONNA LLC-HQ - Raleigh-Durham' },
    { id: '122389', path: '122389-field-service-engineer-orlando-fl', title: 'Field Service Engineer - Orlando, FL', type: 'Full-time', location: 'Remote' },
  ]);
  assert.deepEqual(trinet.boardMeta(LIST), { companyName: 'IONNA LLC', logoUrl: null });
  assert.equal(trinet.isListPage(LIST), true);
  assert.equal(trinet.isEmptyList(LIST), false);
  assert.deepEqual([trinet.isListPage(EMPTY), trinet.isEmptyList(EMPTY), trinet.parseListPage(EMPTY).length], [true, true, 0]);
  assert.equal(trinet.isListPage('<html><body>Just a moment...</body></html>'), false);
});

test('trinet: the embed widget rows split "Location: {label} - {type}" on the last dash', () => {
  assert.deepEqual(trinet.parseEmbedPage(EMBED), [
    { id: '126856', path: '126856-logistics-specialist-i-pharmacy', title: 'Logistics Specialist I- Pharmacy', type: 'Full-time', location: 'Austin Pharmacy' },
    { id: '126858', path: '126858-product-manager-provider-experience', title: 'Product Manager, Provider Experience', type: 'Full-time', location: 'Remote- Remote' },
    { id: '124747', path: '124747-staff-accountant', title: 'Staff Accountant', type: 'Full-time', location: 'Curative-HQ' },
  ]);
  assert.equal(trinet.isEmbedPage(EMBED), true);
  assert.deepEqual(trinet.parseEmbedPage(LIST), []);
});

test('trinet: a posting page becomes a job with its text, category, pay and map-pin location', () => {
  const p = trinet.parsePosting(JOB);
  assert.deepEqual([p.title, p.location, p.category, p.type, p.experience, p.salary], ['Staff Accountant', 'Austin, TX', 'Finance/Accounting', 'Full-time', 'Entry Level', '$60,000 - $65,000']);
  const j = trinet.toJob({ id: '124747', path: '124747-staff-accountant', title: 'x', type: null, location: 'Curative-HQ' }, '130621-curative-hr-llc', p);
  assert.equal(j.external_id, 'trinet_124747');
  assert.equal(j.title, 'Staff Accountant');
  assert.equal(j.department, 'Finance/Accounting');
  assert.equal(j.location, 'Austin, TX');
  assert.equal(j.workplace_type, null);
  assert.equal(j.employment_type, 'Full-time');
  // The page names no pay period, so none is claimed.
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [60000, 65000, 'USD', null]);
  assert.equal(j.url, 'https://app.trinethire.com/companies/130621-curative-hr-llc/jobs/124747-staff-accountant');
  assert.equal(j.posted_at, null);
  assert.match(j.description, /^<p style=/);
  assert.match(j.description, /Curative is building the future of health insurance/);
  // The text holds a nested <div>; it is read through its own closing tag, not the first one, and stops before the apply form.
  assert.match(j.description, /Reconciles processed work[\s\S]*<\/ul><\/div>$/);
  assert.doesNotMatch(j.description, /Apply for this job/);
  assert.deepEqual(j.raw_data, { id: '124747', slug: '130621-curative-hr-llc', location_label: 'Curative-HQ', experience: 'Entry Level', salary_text: '$60,000 - $65,000' });
  assert.equal(trinet.parsePosting('<html><title>404 (Page Not Found)</title></html>'), null);
});

test('trinet: pay lines and a row that stands on its own', () => {
  assert.deepEqual(trinet.parseSalary('$15.00 - $25.00 per hour'), { min: 15, max: 25, currency: 'USD', interval: 'hour' });
  assert.deepEqual(trinet.parseSalary('$90,000 annually'), { min: 90000, max: 90000, currency: 'USD', interval: 'year' });
  assert.deepEqual(trinet.parseSalary('DOE'), { min: null, max: null, currency: null, interval: null });
  // No posting page read: the list row is the job, and a "Remote" label marks it remote.
  const bare = trinet.toJob({ id: '127117', path: '127117-senior-director', title: 'Senior Director', type: 'Full-time', location: 'Remote' }, '324552-ionna-llc', null);
  assert.deepEqual([bare.title, bare.location, bare.workplace_type, bare.employment_type, bare.description, bare.salary_min],
    ['Senior Director', 'Remote', 'remote', 'Full-time', null, null]);
});

test('trinet: fetchJobs joins the career page and the embed widget, then reads each posting', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    const p = String(url).replace('https://app.trinethire.com/companies/130621-curative-hr-llc', '');
    seen.push(p);
    if (p === '/jobs') return html(LIST.replace(/324552-ionna-llc\/jobs\/127117-senior-director-of-construction-commissioning/, '130621-curative-hr-llc/jobs/126856-logistics-specialist-i-pharmacy'));
    if (p === '/jobs/embed') return html(EMBED);
    if (p === '/jobs/126858-product-manager-provider-experience') return html('gone', 404);
    if (/^\/jobs\/\d+-/.test(p)) return html(JOB);
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await trinet.fetchJobs('130621-curative-hr-llc');
  assert.deepEqual(seen, ['/jobs', '/jobs/embed', '/jobs/126856-logistics-specialist-i-pharmacy', '/jobs/126140-field-service-coordinator',
    '/jobs/122389-field-service-engineer-orlando-fl', '/jobs/126858-product-manager-provider-experience', '/jobs/124747-staff-accountant']);
  // 126856 is on both lists and comes back once; 126858 and 124747 are on the widget only.
  assert.deepEqual(jobs.map((j) => j.external_id), ['trinet_126856', 'trinet_126140', 'trinet_122389', 'trinet_126858', 'trinet_124747']);
  // The posting that would not load keeps its widget row.
  assert.deepEqual([jobs[3].title, jobs[3].location, jobs[3].workplace_type, jobs[3].description], ['Product Manager, Provider Experience', 'Remote- Remote', 'remote', null]);
  assert.equal(jobs[4].raw_data.location_label, 'Curative-HQ');
  assert.deepEqual(meta, { companyName: 'IONNA LLC', logoUrl: null, capped: false });
});

test('trinet: a career page with nothing open still reads the widget', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/\/embed$/.test(url) ? html('<ul id="jobs-list">\n</ul>') : html(EMPTY)));
  const { jobs, meta } = await trinet.fetchJobs('215203-synop-inc');
  assert.deepEqual(jobs, []);
  assert.equal(meta.companyName, 'Synop, Inc.');
});

test('trinet: an unknown company is permanent; a strange page or a failed widget is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html('<title>404 (Page Not Found)</title>', 404));
  await assert.rejects(trinet.fetchJobs('999999999-zz-nope'), (e) => permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Just a moment...</body></html>'));
  await assert.rejects(trinet.fetchJobs('324552-ionna-llc'), (e) => /unexpected page \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 403));
  await assert.rejects(trinet.fetchJobs('324552-ionna-llc'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  // The career page loads but the widget does not: the board is not reported with half its jobs.
  t.mock.method(global, 'fetch', async (url) => (/\/embed$/.test(url) ? html('', 403) : html(LIST)));
  await assert.rejects(trinet.fetchJobs('324552-ionna-llc'), (e) => /HTTP 403 \(retry\)/.test(e.message));
});

test('trinet: fetchDescription gives the posting text, SKIP when it is gone, and throws on a passing fault', async (t) => {
  const url = 'https://app.trinethire.com/companies/130621-curative-hr-llc/jobs/124747-staff-accountant';
  t.mock.method(global, 'fetch', async () => html(JOB));
  assert.match(await trinet.fetchDescription(url), /Curative is building the future/);
  assert.equal(await trinet.fetchDescription('https://example.com/jobs/1'), 'SKIP');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 404));
  assert.equal(await trinet.fetchDescription(url), 'SKIP');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('', 403));
  await assert.rejects(trinet.fetchDescription(url), /\(retry\)/);
});
