'use strict';
/**
 * JOIN: the offline parts. Fixtures cut from live pages 2026-12-08 (p3b pages 1 and 3, Ferto Health
 * with no openings, a JOIN posting): the JSON-LD and the page-data island kept, the UI message
 * table and the rest of the markup dropped.
 */
process.env.JOIN_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const join = require('../src/adapters/join');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const PAGE1 = fixture('join-company.html');
const PAGE3 = fixture('join-company-last.html');
const EMPTY = fixture('join-company-empty.html');
const JOB = fixture('join-job.html');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const ROW = { id: 16108098, idParam: '16995294-engineering-manager-m-f-d', title: 'Engineering Manager (m/f/d)', createdAt: '2026-05-04T14:49:10.217Z', workplaceType: 'HYBRID', remoteType: null, city: { cityName: 'Berlin', countryName: 'Germany' }, employmentType: { name: 'Employee' }, category: { name: 'Software Development' }, country: { iso3166: 'DE' } };

test('join: the slug is the company path, lower case, from a bare name, a company URL or a posting URL', () => {
  assert.equal(join.slugOf('Roger'), 'roger');
  assert.equal(join.slugOf('https://join.com/companies/roger'), 'roger');
  assert.equal(join.slugOf('https://join.com/companies/anton-roboticscom/16976432-forward-deployed-engineer?pid=1'), 'anton-roboticscom');
  assert.equal(join.slugOf('https://join.com/de/companies/p3b/16987638-applikationsmanager-in-erp-80-100'), 'p3b');
  assert.equal(join.careerUrl('roger'), 'https://join.com/companies/roger');
  assert.throws(() => join.slugOf('https://join.com/companies/sitemap.xml'), /HTTP 404/);
  assert.throws(() => join.slugOf('https://join.com/pricing'), /HTTP 404/);
  assert.throws(() => join.slugOf('bad slug!'), /HTTP 404/);
});

test('join: a company page gives five rows, the page count, the company and its logo', () => {
  const p = join.parseCompanyPage(PAGE1);
  assert.deepEqual([p.page, p.pageCount, p.rows.length, p.company.name], [1, 3, 5, 'p3b AG']);
  assert.equal(p.logoUrl, 'https://cdn.join.com/6531089a104c6a00085c10ce/p-3-b-ag-logo-m.jpg');
  assert.deepEqual(p.rows.map((r) => r.id), [16873831, 16291257, 15864289, 16176451, 16019867]);
  // The last page: one job, the "Spontaneous application" card took the other slot.
  const last = join.parseCompanyPage(PAGE3);
  assert.deepEqual([last.page, last.pageCount, last.rows.map((r) => r.title)], [3, 3, ['Software-Entwickler:in .NET / Azure 80-100%']]);
  const none = join.parseCompanyPage(EMPTY);
  assert.deepEqual([none.pageCount, none.rows.length, none.company.name], [0, 0, 'Ferto Health GmbH']);
  assert.equal(join.parseCompanyPage('<html><body>Down for maintenance</body></html>'), null);
  // The 2026-12-07 form of the same data.
  const legacy = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { pageData: join.parsePageData(PAGE3) } } })}</script>`;
  assert.equal(join.parseCompanyPage(legacy).rows[0].id, 15665488);
});

test('join: a row alone is a job keyed on the stable id, not the number in the URL', () => {
  const j = join.toJob(join.parseCompanyPage(PAGE1).rows[0], 'p3b', null);
  assert.equal(j.external_id, 'join_16873831');
  assert.equal(j.url, 'https://join.com/companies/p3b/16987638-applikationsmanager-in-erp-80-100');
  assert.deepEqual([j.title, j.department, j.location, j.workplace_type, j.employment_type, j.description, j.salary_min, j.posted_at],
    ['Applikationsmanager:in ERP 80-100%', 'SAP/ERP Consulting, Development', 'Moosseedorf, Switzerland', 'hybrid', 'Employee', null, null, '2026-10-26T08:10:48.491Z']);
  assert.deepEqual(j.raw_data, { id: 16873831, slug: 'p3b', last_id: 16987638, remote_type: null, country: 'CH' });
});

test('join: a posting page adds the HTML text, the employment type and pay (kept in cents)', () => {
  const p = join.parseJobPage(JOB);
  assert.deepEqual([p.id, p.lastId, p.status], [16108098, 16995294, 'ONLINE']);
  const j = join.toJob(ROW, 'join', p);
  assert.equal(j.external_id, 'join_16108098');
  assert.equal(j.url, 'https://join.com/companies/join/16995294-engineering-manager-m-f-d');
  assert.deepEqual([j.location, j.workplace_type, j.employment_type, j.department], ['Berlin, Germany', 'hybrid', 'Full-time', 'Software Development']);
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [110000, 120000, 'EUR', 'year']);
  assert.equal(j.description.length, 5460);
  assert.match(j.description, /^<p><strong>Why this role matter<\/strong><\/p>/);
  // The JSON-LD carries the same text and stands in when the island has none.
  const ld = join.parsePosting(JOB);
  assert.equal(ld.title, 'Engineering Manager (m/f/d)');
  assert.equal(join.toJob(ROW, 'join', { ...p, description: null }, ld).description, j.description);
  // One figure, monthly: 241000 cents is 2,410.
  const intern = join.toJob(ROW, 'join', { salaryAmountFrom: { amount: 241000, currency: 'EUR' }, salaryAmountTo: null, salaryFrequency: 'PER_MONTH', employmentType: { googleType: 'INTERN', name: 'Praktikum' } });
  assert.deepEqual([intern.salary_min, intern.salary_max, intern.salary_currency, intern.salary_interval, intern.employment_type], [2410, 2410, 'EUR', 'month', 'Internship']);
  // A remote row keeps the place the company gives and says remote.
  const remote = join.toJob({ ...ROW, workplaceType: 'REMOTE', remoteType: 'ANYWHERE', city: { cityName: 'Zug', countryName: 'Switzerland' } }, 'qiibee', null);
  assert.deepEqual([remote.location, remote.workplace_type, remote.raw_data.remote_type], ['Zug, Switzerland', 'remote', 'ANYWHERE']);
});

test('join: fetchJobs walks every page of five, then reads each posting (following a moved number)', async (t) => {
  const seen = [];
  const posting = (id) => JOB.replace('"job":{"id":16108098,', `"job":{"id":${id},`);
  t.mock.method(global, 'fetch', async (url) => {
    const u = String(url).replace('https://join.com/companies/p3b', '');
    seen.push(u);
    if (u === '') return html(PAGE1);
    if (u === '?page=2') return html(PAGE1.replace('"pagination":{"page":1,', '"pagination":{"page":2,'));
    if (u === '?page=3') return html(PAGE3);
    if (u === '/17009343-it-security-engineer-80-100-w-m-d') return html('gone', 404);
    if (u === '/16987638-applikationsmanager-in-erp-80-100') return html('', 301, { location: 'https://join.com/companies/p3b/17020000-applikationsmanager-in-erp-80-100' });
    if (u === '/17020000-applikationsmanager-in-erp-80-100') return html(posting(16873831));
    return html(posting(1));
  });
  const { jobs, meta } = await join.fetchJobs('p3b');
  assert.deepEqual(seen.slice(0, 5), ['', '?page=2', '?page=3', '/16987638-applikationsmanager-in-erp-80-100', '/17020000-applikationsmanager-in-erp-80-100']);
  // Page 2 repeated page 1's rows here, so six jobs: five and the one on the last page.
  assert.deepEqual(jobs.map((j) => j.external_id), ['join_16873831', 'join_16291257', 'join_15864289', 'join_16176451', 'join_16019867', 'join_15665488']);
  assert.equal(jobs[0].description.length, 5460);
  // A posting that would not load, and one whose page turned out to be another job, keep the list row.
  assert.deepEqual([jobs[1].title, jobs[1].description], ['IT-Security Engineer 80-100% (w/m/d)', null]);
  assert.equal(jobs[2].description, null);
  assert.deepEqual(meta, { companyName: 'p3b AG', logoUrl: 'https://cdn.join.com/6531089a104c6a00085c10ce/p-3-b-ag-logo-m.jpg', capped: false });
});

test('join: no openings is no jobs; an unknown company is permanent; a strange or blocked page is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => html(EMPTY));
  const { jobs, meta } = await join.fetchJobs('fertoaicom');
  assert.deepEqual(jobs, []);
  assert.equal(meta.companyName, 'Ferto Health GmbH');
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<title>Page not found (404) | JOIN</title>', 404));
  await assert.rejects(join.fetchJobs('zz-no-such-co'), (e) => /^JOIN HTTP 404/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<html><body>Down for maintenance</body></html>'));
  await assert.rejects(join.fetchJobs('p3b'), (e) => /unexpected page \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => html('<title>Attention Required! | Cloudflare</title>', 403));
  await assert.rejects(join.fetchJobs('p3b'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('join: fetchDescription gives the posting HTML, SKIP for a gone posting or a foreign URL', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/16995294/.test(url) ? html(JOB) : html('gone', 404)));
  assert.match(await join.fetchDescription('https://join.com/companies/join/16995294-engineering-manager-m-f-d'), /^<p><strong>Why this role matter/);
  assert.equal(await join.fetchDescription('https://join.com/companies/join/1-gone'), 'SKIP');
  assert.equal(await join.fetchDescription('https://join.com/companies/join'), 'SKIP');
});
