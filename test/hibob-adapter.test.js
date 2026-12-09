'use strict';
/**
 * HiBob career sites: the offline parts. Fixtures trimmed from live /api/job-ad and /api/career-site
 * answers 2026-12-08 (HiBob's own site: 2 of 102 postings; Carhartt WIP: 2 of 7), long texts cut short.
 */
process.env.HIBOB_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const hibob = require('../src/adapters/hibob');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const ADS = fixture('hibob-job-ad.json');
const ADS_CARHARTT = fixture('hibob-job-ad-carhartt.json');
const SITE = fixture('hibob-career-site.json');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const UNAUTHORIZED = { servlet: 'jersey', message: 'Unauthorized', url: '/api/job-ad', status: '401' };

test('hibob: the slug is the tenant subdomain, from a bare name, a site URL or a posting URL', () => {
  assert.equal(hibob.slugOf('Onmo'), 'onmo');
  assert.equal(hibob.slugOf('https://carhartt-wip.careers.hibob.com/'), 'carhartt-wip');
  assert.equal(hibob.slugOf('https://hibob-525684e4629849.careers.hibob.com/jobs/1117e463-ff21-4b8d-a06f-2ccc8f3c9f54'), 'hibob-525684e4629849');
  assert.equal(hibob.slugOf('careers.careers.hibob.com'), 'careers');
  assert.equal(hibob.slugOf('Onmo@onmo.careers.hibob.com'), 'onmo');
  assert.equal(hibob.careerUrl('onmo'), 'https://onmo.careers.hibob.com/');
  assert.throws(() => hibob.slugOf('https://careers.hibob.com/'), /HiBob HTTP 404 \(not found\)/);
  assert.throws(() => hibob.slugOf('https://app.hibob.com/login'), /HTTP 404/);
  assert.throws(() => hibob.slugOf('www'), /HTTP 404/);
  assert.throws(() => hibob.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => hibob.slugOf(''), /HTTP 404/);
});

test('hibob: a job-ad answer gives each posting once; anything else is not an empty board', () => {
  assert.deepEqual(hibob.parseJobAds(ADS).map((a) => a.id), ['1117e463-ff21-4b8d-a06f-2ccc8f3c9f54', 'a7edd505-906b-4cd4-885f-4cb1fbc570d4']);
  assert.equal(hibob.parseJobAds({ jobAdDetails: [ADS.jobAdDetails[0], ADS.jobAdDetails[0], { id: null }] }).length, 1);
  assert.deepEqual(hibob.parseJobAds({ filterGroups: {}, jobAdDetails: [], jobOpeningMetadata: [] }), []);
  assert.throws(() => hibob.parseJobAds(UNAUTHORIZED), /unexpected answer \(retry\)/);
  assert.throws(() => hibob.parseJobAds(null), /\(retry\)/);
});

test('hibob: a posting with a posting location reads "city, region, country"; a title-only label adds no heading', () => {
  const j = hibob.toJob(ADS.jobAdDetails[0], 'hibob-525684e4629849');
  assert.equal(j.external_id, 'hibob_1117e463-ff21-4b8d-a06f-2ccc8f3c9f54');
  assert.equal(j.title, 'Customer Experience Specialist, APJ');
  assert.equal(j.department, 'Customer Success');
  assert.equal(j.location, 'Sydney, NSW, Australia');
  assert.equal(j.workplace_type, 'hybrid');
  assert.equal(j.employment_type, 'Permanent');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.posted_at, '2026-11-17T05:05:08.234994Z');
  assert.equal(j.url, 'https://hibob-525684e4629849.careers.hibob.com/jobs/1117e463-ff21-4b8d-a06f-2ccc8f3c9f54');
  assert.match(j.description, /^HiBob is a modern People Platform/);
  assert.doesNotMatch(j.description, /<h3>/);
  assert.deepEqual(j.raw_data, { id: '1117e463-ff21-4b8d-a06f-2ccc8f3c9f54', slug: 'hibob-525684e4629849', site: 'Australia', country: 'Australia', language: 'en' });
});

test('hibob: no posting locations falls back to the country; pay and remote are read', () => {
  const j = hibob.toJob(ADS.jobAdDetails[1], 'careers');
  assert.equal(j.title, 'Sales Director - Mid Market');
  assert.equal(j.location, 'United States'); // site is "US", an office label
  assert.equal(j.workplace_type, 'remote');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [150000, 200000, 'USD', 'year']);
});

test('hibob: the text is every filled section under its label, then the pay note', () => {
  const [analyst, associate] = ADS_CARHARTT.jobAdDetails.map((a) => hibob.toJob(a, 'carhartt-wip'));
  const heads = [...analyst.description.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(heads, ['Summary', 'Core Responsibilities', 'Skills and Qualifications', 'Job Benefits', 'Compensation']);
  assert.match(analyst.description, /<h3>Job Benefits<\/h3>\n<ul><li>Comprehensive Health Benefits<\/li>/);
  assert.match(analyst.description, /<h3>Compensation<\/h3>\n<strong>Location<\/strong>: Full time at our Soho NY office/);
  assert.deepEqual([associate.title, associate.location, associate.workplace_type], ['Part-Time Sales Associate', 'Canada', 'onsite']);
  assert.deepEqual([associate.salary_min, associate.salary_max, associate.salary_currency, associate.salary_interval], [18, 20, 'CAD', 'hour']);
  assert.equal(associate.raw_data.site, 'Toronto Store');
  // Pieces on their own.
  assert.equal(hibob.adDescription({ title: 'x' }), null);
  assert.equal(hibob.adDescription({ title: 'x', description: '<p> </p>', requirements: '' }), null);
  assert.equal(hibob.adDescription({ title: 'Cook', description: '<p>Cook things.</p>', requirements: '<p>Knives.</p>', sectionLabels: { description: 'cook', requirements: 'You <3 food' } }),
    '<p>Cook things.</p>\n<h3>You &lt;3 food</h3>\n<p>Knives.</p>');
});

test('hibob: location shapes', () => {
  const loc = hibob.adLocation;
  assert.equal(loc({ country: 'Israel', postingLocations: [] }), 'Israel');
  assert.equal(loc({ country: 'Germany', postingLocations: [{ city: 'Berlin', region: 'Berlin', country: 'Germany' }] }), 'Berlin, Germany');
  assert.equal(loc({ country: 'UK', postingLocations: [{ city: 'London', region: 'England', country: 'United Kingdom', showCity: true, showRegion: false }, { city: 'Lisbon', country: 'Portugal' }] }),
    'London, United Kingdom / Lisbon, Portugal');
  assert.equal(loc({ country: 'UK', hideLocationInformation: true, postingLocations: [{ city: 'London' }] }), null);
  assert.equal(loc({}), null);
});

test('hibob: the career-site answer names the employer and its logo', () => {
  const m = hibob.siteMeta(SITE);
  assert.equal(m.companyName, 'Carhartt Work in Progress');
  assert.match(m.logoUrl, /^https:\/\/media-process\.hibob\.com\/image\/upload\/v1\/hibob\/image\/636614\/images\/[0-9a-f-]+\?token=/);
  assert.deepEqual(hibob.siteMeta({ companyName: ' Onmo ', sections: [{ type: 'header', data: {} }] }), { companyName: 'Onmo', logoUrl: null });
  assert.deepEqual(hibob.siteMeta(null), { companyName: null, logoUrl: null });
});

test('hibob: fetchJobs sends the companyIdentifier header the page sends, and costs two requests', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    seen.push([String(url), opts.headers.companyIdentifier]);
    if (opts.headers.companyIdentifier !== 'carhartt-wip') return json(UNAUTHORIZED, 401);
    if (/\/api\/job-ad$/.test(url)) return json(ADS_CARHARTT);
    if (/\/api\/career-site$/.test(url)) return json(SITE);
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await hibob.fetchJobs('https://carhartt-wip.careers.hibob.com/jobs/84482bd4-54df-419a-8fbe-8ca28e592c53');
  assert.deepEqual(seen, [['https://carhartt-wip.careers.hibob.com/api/job-ad', 'carhartt-wip'], ['https://carhartt-wip.careers.hibob.com/api/career-site', 'carhartt-wip']]);
  assert.deepEqual(jobs.map((j) => j.external_id), ['hibob_84482bd4-54df-419a-8fbe-8ca28e592c53', 'hibob_ec79e8ff-b082-4c2c-a1cd-5c1adf46e66d']);
  assert.equal(meta.companyName, 'Carhartt Work in Progress');
  assert.equal(meta.capped, false);
});

test('hibob: a site with no postings is no jobs; a failed career-site call does not fail the crawl', async (t) => {
  t.mock.method(global, 'fetch', async (url) => (/\/api\/job-ad$/.test(url) ? json({ filterGroups: {}, jobAdDetails: [], jobOpeningMetadata: [] }) : json({ message: 'An unexpected error occurred' }, 400)));
  const out = await hibob.fetchJobs('onmo');
  assert.deepEqual(out, { jobs: [] });
});

test('hibob: an unknown tenant (401 with the header sent) is permanent; other faults are retried', async (t) => {
  t.mock.method(global, 'fetch', async () => json(UNAUTHORIZED, 401));
  await assert.rejects(hibob.fetchJobs('zz-no-such-tenant'), (e) => /^HiBob HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ message: 'nope' }, 403));
  await assert.rejects(hibob.fetchJobs('onmo'), (e) => /HiBob HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => new Response('<html>Just a moment...</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  await assert.rejects(hibob.fetchJobs('onmo'), (e) => /unexpected answer \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ jobs: [] }));
  await assert.rejects(hibob.fetchJobs('onmo'), (e) => /unexpected answer \(retry\)/.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => { throw new Error('socket hang up'); });
  await assert.rejects(hibob.fetchJobs('onmo'), (e) => /network error \(retry\)/.test(e.message) && !permanent.test(e.message));
});
