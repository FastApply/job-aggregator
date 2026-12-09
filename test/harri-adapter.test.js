'use strict';
/**
 * Harri: the offline parts. Fixtures trimmed from live gateway.harri.com answers 2026-12-08
 * (City Winery Chicago and its parent City Winery International: 3 of 30 search rows, one posting
 * with its text cut short, the location's brand record without its contact details).
 */
process.env.HARRI_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const harri = require('../src/adapters/harri');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const SLUG = fixture('harri-slug.json');
const SEARCH = fixture('harri-search.json');
const JOB = fixture('harri-job.json');
const BRAND = fixture('harri-brand.json');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

test('harri: the slug is the profile path, case kept, from a bare slug, a profile URL or a posting URL', () => {
  assert.equal(harri.slugOf('City-Winery-Chicago'), 'City-Winery-Chicago');
  assert.equal(harri.slugOf('https://harri.com/Man-BeB1uvjUvJQE'), 'Man-BeB1uvjUvJQE');
  assert.equal(harri.slugOf('https://www.harri.com/copper-vine/job/2689254-line-cook-3-chef-tournant?x=1'), 'copper-vine');
  assert.equal(harri.slugOf('harri.com/internal/hearthkitchen'), 'hearthkitchen');
  assert.equal(harri.careerUrl('HawksmoorChicago'), 'https://harri.com/HawksmoorChicago');
  assert.throws(() => harri.slugOf('https://harri.com/'), /Harri HTTP 404 \(not found\)/);
  assert.throws(() => harri.slugOf('https://harri.com/login'), /HTTP 404/);
  assert.throws(() => harri.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => harri.slugOf(''), /HTTP 404/);
});

test('harri: the slug lookup gives the brand id; "Slug not found" and a closed brand are permanent, other 400s pass', () => {
  assert.deepEqual(harri.parseSlugLookup(200, SLUG), { id: 1975120, type: 'brand', careerPortal: false });
  const gone = [
    () => harri.parseSlugLookup(400, { data: 'Slug not found', status_code: 400, status: 'Error' }),
    () => harri.parseSlugLookup(400, { data: { code: 'BRAND_NOT_REACHABLE', message: "You can't reach this brand" }, status_code: 400 }),
    () => harri.parseSlugLookup(200, { data: { ...SLUG.data, is_archived: true } }),
  ];
  for (const f of gone) assert.throws(f, (e) => /Harri HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));
  const passing = [
    () => harri.parseSlugLookup(400, { data: [{ field: 'x', error: 'bad' }], status_code: 400 }),
    () => harri.parseSlugLookup(401, { message: 'Unauthorized' }),
    () => harri.parseSlugLookup(200, null),
  ];
  for (const f of passing) assert.throws(f, (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('harri: a search answer gives its rows and the hit count; anything else is not an empty board', () => {
  const { hits, rows } = harri.parseSearch(SEARCH);
  assert.equal(hits, 30);
  assert.deepEqual(rows.map((r) => r.id), [2862647, 2875993, 2870667]);
  assert.deepEqual(harri.parseSearch({ data: { hits: 0, results: [] } }), { hits: 0, rows: [] });
  for (const bad of [null, {}, { data: [{ field: 'brand_level_ids', error: 'required' }] }, { message: 'Unauthorized' }]) {
    assert.throws(() => harri.parseSearch(bad), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  }
});

test('harri: a search row with its posting becomes a job with text, place, hours, pay and the location that hires', () => {
  const row = harri.parseSearch(SEARCH).rows[0];
  const j = harri.toJob(row, JOB.data, 'city-winery-international');
  assert.equal(j.external_id, 'harri_2862647');
  assert.equal(j.title, 'Sommelier');
  assert.equal(j.department, 'Front of House');
  assert.equal(j.location, 'Chicago, IL, US');
  assert.equal(j.workplace_type, null);
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [20, 20, 'USD', 'hour']);
  assert.equal(j.posted_at, '2026-11-11T16:04:39.000Z');
  // The posting opens under the location's own slug, whichever board listed it.
  assert.equal(j.url, 'https://harri.com/City-Winery-Chicago/job/2862647-sommelier');
  assert.match(j.description, /^<div><p class="MsoNormal"><i>A rare opportunity/);
  assert.deepEqual(j.raw_data, { id: 2862647, slug: 'city-winery-international', brand_id: 1975120, brand_slug: 'City-Winery-Chicago', hiring_company: 'City Winery Chicago', plus_tips: true });
});

test('harri: a row whose posting was not read stands on its own, with the list pay and no text', () => {
  const [, ranged, salaried] = harri.parseSearch(SEARCH).rows;
  const a = harri.toJob(ranged, null, 'city-winery-international');
  assert.deepEqual([a.title, a.location, a.description, a.employment_type], ['Host', 'New York, New York, US', null, null]);
  assert.deepEqual([a.salary_min, a.salary_max, a.salary_currency, a.salary_interval], [17, 18, 'USD', 'hour']);
  assert.equal(a.url, 'https://harri.com/Ofcorsica/job/2875993-host');
  assert.equal(a.posted_at, '2026-12-03T18:52:59.000Z');
  const b = harri.toJob(salaried, null, 'city-winery-international');
  assert.deepEqual([b.title, b.salary_min, b.salary_max, b.salary_interval], ['Executive Sous Chef', 75000, 75000, 'year']);
  // "To be discussed" is no pay.
  const none = harri.toJob({ id: 1, aliasPosition: 'Line Cook / Prep', brand: { slug: 'x' }, compensation: { code: 'TO_BE_DISCUSSED', rate: null } }, null, 'x');
  assert.deepEqual([none.salary_min, none.salary_max, none.salary_currency, none.salary_interval, none.location], [null, null, null, null, null]);
  assert.equal(none.url, 'https://harri.com/x/job/1-line-cook-prep');
});

test('harri: the brand record gives the name and the profile image as the logo', () => {
  assert.deepEqual(harri.brandMeta(BRAND), {
    companyName: 'City Winery Chicago',
    logoUrl: 'https://media-cdn.harri.com/brands/1975120/brand_profile/4dea86a1d23846849311536eb86f8205/240_240.jpeg',
  });
  assert.deepEqual(harri.brandMeta({ data: { name: 'X', BrandMedia: [] } }), { companyName: 'X', logoUrl: null });
  assert.deepEqual(harri.brandMeta(null), { companyName: null, logoUrl: null });
  assert.equal(harri.urlize(' Line Cook 3/ Chef Tournant '), 'line-cook-3-chef-tournant');
});

test('harri: fetchJobs looks the slug up, pages the search, reads each posting, and classifies failures', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${String(url).replace('https://gateway.harri.com', '')}`);
    if (/\/profile\/slug\/City-Winery-Chicago$/.test(url)) return json(SLUG);
    if (/\/harri_search\/search_jobs$/.test(url)) {
      assert.deepEqual(JSON.parse(init.body), { brand_level_ids: [1975120], size: 100, start: 0, source: 'web', flow: 'CAREER_PORTAL', sort: ['publish_date'], sort_type: 'desc' });
      return json({ data: { hits: 1, results: [SEARCH.data.results[0]] } });
    }
    if (/\/profile\/brand\/1975120$/.test(url)) return json(BRAND);
    if (/\/profile\/job\/2862647$/.test(url)) return json(JOB);
    return json({ message: 'Unauthorized' }, 401);
  };
  const out = await harri.fetchJobs('https://harri.com/City-Winery-Chicago');
  assert.deepEqual(calls, [
    'GET /core/api/v1/profile/slug/City-Winery-Chicago',
    'POST /core/api/v1/harri_search/search_jobs',
    'GET /core-reader/api/v1/profile/brand/1975120',
    'GET /core-reader/api/v1/profile/job/2862647',
  ]);
  assert.equal(out.jobs.length, 1);
  assert.equal(out.jobs[0].external_id, 'harri_2862647');
  assert.match(out.jobs[0].description, /City Winery/);
  assert.deepEqual(out.meta, { companyName: 'City Winery Chicago', logoUrl: 'https://media-cdn.harri.com/brands/1975120/brand_profile/4dea86a1d23846849311536eb86f8205/240_240.jpeg', capped: false });

  global.fetch = async () => json({ data: 'Slug not found', status_code: 400, status: 'Error' }, 400);
  await assert.rejects(harri.fetchJobs('no-such-profile'), (e) => /Harri HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));

  // The search refusing is a passing fault, never an empty board.
  global.fetch = async (url) => (/\/profile\/slug\//.test(url) ? json(SLUG) : json({ data: [{ field: 'brand_level_ids', error: 'Invalid data' }], status_code: 400 }, 400));
  await assert.rejects(harri.fetchJobs('City-Winery-Chicago'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));

  global.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(harri.fetchJobs('City-Winery-Chicago'), (e) => /Harri network error \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('harri: fetchDescription reads one posting; a gone or expired one is SKIP, a passing fault throws', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async (url) => { assert.equal(url, 'https://gateway.harri.com/core-reader/api/v1/profile/job/2862647'); return json(JOB); };
  assert.match(await harri.fetchDescription('https://harri.com/City-Winery-Chicago/job/2862647-sommelier'), /^<div><p class="MsoNormal">/);
  global.fetch = async () => json({ errors: [{ status: 422, code: 'RESOURCE_EXCEPTION', detail: 'JOB_NOT_FOUND' }] }, 422);
  assert.equal(await harri.fetchDescription('https://harri.com/x/job/999-gone'), 'SKIP');
  global.fetch = async () => json({ data: { job: { ...JOB.data.job, status: 'EXPIRED' } } });
  assert.equal(await harri.fetchDescription('https://harri.com/x/job/1-kitchen-manager'), 'SKIP');
  assert.equal(await harri.fetchDescription('https://example.com/x/job/1'), 'SKIP');
  global.fetch = async () => json({ message: 'Unauthorized' }, 401);
  await assert.rejects(harri.fetchDescription('https://harri.com/x/job/1-a'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
});
