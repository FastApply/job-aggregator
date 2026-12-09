'use strict';
/**
 * TalentReef (jobappnetwork): the offline parts. Fixtures trimmed from live answers 2026-12-08
 * (client 13046, a Culver's franchisee: 2 of 15 postings with their text cut short; the
 * sterling-restaurants career page without its layout).
 */
process.env.TALENTREEF_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const talentreef = require('../src/adapters/talentreef');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const SEARCH = fixture('talentreef-search.json');
const PAGE = fixture('talentreef-career-page.json');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const EMPTY = { took: 1, timed_out: false, hits: { total: 0, max_score: null, hits: [] } };

test('talentreef: the slug is the client id, from a bare id, a search page or a posting URL; a vanity alias is kept as it is', () => {
  assert.equal(talentreef.slugOf('19527'), '19527');
  assert.equal(talentreef.slugOf(' 019527 '), '19527');
  assert.equal(talentreef.slugOf('https://apply.jobappnetwork.com/clients/22173'), '22173');
  assert.equal(talentreef.slugOf('https://apply.jobappnetwork.com/clients/21655/posting/9870171/en?utm=x'), '21655');
  assert.equal(talentreef.slugOf('https://apply.jobappnetwork.com/sterling-restaurants/en'), 'sterling-restaurants');
  assert.equal(talentreef.slugOf('sterling-restaurants'), 'sterling-restaurants');
  assert.equal(talentreef.careerUrl('19527'), 'https://apply.jobappnetwork.com/clients/19527');
  assert.equal(talentreef.careerUrl('sterling-restaurants'), 'https://apply.jobappnetwork.com/sterling-restaurants');
  assert.throws(() => talentreef.slugOf('https://apply.jobappnetwork.com/clients/'), /TalentReef HTTP 404 \(not found\)/);
  assert.throws(() => talentreef.slugOf('https://apply.jobappnetwork.com/unsubscribe/email'), /HTTP 404/);
  assert.throws(() => talentreef.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => talentreef.slugOf(''), /HTTP 404/);
});

test('talentreef: the search body filters by client, keeps to external postings, never asks for the recruiter, and pages in a stable order', () => {
  const b = talentreef.searchBody({ clientIds: ['13046'] }, 100);
  assert.deepEqual([b.from, b.size], [100, 100]);
  assert.deepEqual(b.query, { bool: { filter: [{ terms: { 'clientId.raw': ['13046'] } }, { terms: { internalOrExternal: ['externalOnly'] } }] } });
  assert.deepEqual(b.sort, [{ 'positionType.raw': { order: 'asc' } }, { jobId: { order: 'asc' } }]);
  assert.ok(b._source.includes('description') && b._source.includes('startDate'));
  assert.ok(!b._source.includes('recruiter') && !b._source.includes('manager'));
  const page = talentreef.searchBody(talentreef.parseCareerPage(PAGE));
  assert.deepEqual(page.query.bool.filter.slice(0, 2), [{ terms: { 'clientId.raw': ['12868'] } }, { terms: { 'brand.raw': ["Moe's Southwest Grill"] } }]);
});

test('talentreef: a vanity career page is a client id plus the brands it shows', () => {
  assert.deepEqual(talentreef.parseCareerPage(PAGE), { clientIds: ['12868'], brands: ["Moe's Southwest Grill"], locationIds: [], categories: [], title: "Sterling Moe's" });
  const multi = talentreef.parseCareerPage([{ clientId: '1', locale: 'en', clients: [{ legacyClientId: '19527' }, { legacyClientId: '19528' }], brands: [], locationIds: [7], jobCategories: ['Crew'] }]);
  assert.deepEqual(multi, { clientIds: ['19527', '19528'], brands: [], locationIds: [7], categories: ['Crew'], title: null });
  for (const bad of [null, [], {}, [{ clientId: null }]]) {
    assert.throws(() => talentreef.parseCareerPage(bad), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  }
});

test('talentreef: a search answer gives its postings and the total; anything else is not an empty board', () => {
  const { total, postings } = talentreef.parseSearch(SEARCH);
  assert.equal(total, 15);
  assert.deepEqual(postings.map((p) => p.jobId), [10902599, 9660416]);
  assert.deepEqual(talentreef.parseSearch(EMPTY), { total: 0, postings: [] });
  assert.equal(talentreef.parseSearch({ hits: { total: { value: 3, relation: 'eq' }, hits: [] } }).total, 3);
  for (const bad of [null, {}, { error: { type: 'search_phase_execution_exception' }, status: 400 }, { ...EMPTY, timed_out: true }]) {
    assert.throws(() => talentreef.parseSearch(bad), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  }
});

test('talentreef: a posting becomes a job with its text, store, hours and date; pay only when the employer publishes it', () => {
  const [agm, porter] = talentreef.parseSearch(SEARCH).postings.map(talentreef.toJob);
  assert.equal(agm.external_id, 'talentreef_10902599');
  assert.equal(agm.title, 'Assistant General Manager');
  assert.equal(agm.department, 'Assistant Manager');
  assert.equal(agm.location, 'Riverview, FL, US');
  assert.equal(agm.employment_type, 'Full-time');
  assert.equal(agm.workplace_type, null);
  assert.deepEqual([agm.salary_min, agm.salary_max, agm.salary_currency, agm.salary_interval], [null, null, null, null]);
  assert.equal(agm.url, 'https://apply.jobappnetwork.com/clients/13046/posting/10902599/en');
  assert.equal(agm.posted_at, '2026-02-16T00:00:00.000Z');
  assert.match(agm.description, /^</);
  assert.deepEqual(agm.raw_data, { id: 10902599, client_id: 13046, hiring_company: 'Brandon', brand: "Culver's", store: '719 - Big Bend Rd - Riverview FL', store_number: '719', postal_code: agm.raw_data.postal_code });
  assert.match(agm.raw_data.postal_code, /^\d{5}$/);

  assert.equal(porter.title, 'Porter');
  assert.equal(porter.location, 'Tampa, FL, US');
  assert.deepEqual([porter.salary_min, porter.salary_max, porter.salary_currency, porter.salary_interval], [16, 18, 'USD', 'hour']);
  assert.equal(porter.posted_at, '2026-04-28T00:00:00.000Z');

  // Pay that is on file but not published stays out; a yearly figure is read as a salary.
  const src = SEARCH.hits.hits[1]._source;
  const hidden = talentreef.toJob({ ...src, pubCompensation: 0 });
  assert.deepEqual([hidden.salary_min, hidden.salary_max, hidden.salary_interval], [null, null, null]);
  const yearly = talentreef.toJob({ ...src, minCompensation: 50000, maxCompensation: 60000, maxCompensationType: 'annual', contractType: 'temporarySeasonal', startDate: null, createdDate: '2025-12-09' });
  assert.deepEqual([yearly.salary_min, yearly.salary_max, yearly.salary_interval, yearly.employment_type, yearly.posted_at], [50000, 60000, 'year', 'Temporary / Seasonal', '2025-12-09T00:00:00.000Z']);
});

test('talentreef: fetchJobs pages the search; an empty search is checked against the client before it is called empty', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${String(url).replace('https://prod-kong.internal.talentreef.com', '')}`);
    assert.equal(new URL(url).hostname, 'prod-kong.internal.talentreef.com');
    return json({ ...SEARCH, hits: { ...SEARCH.hits, total: 2 } });
  };
  const out = await talentreef.fetchJobs('https://apply.jobappnetwork.com/clients/13046');
  assert.deepEqual(calls, ['POST /apply/proxy-es/search-en-us/posting/_search']);
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['talentreef_10902599', 'talentreef_9660416']);
  assert.deepEqual(out.meta, { companyName: 'Brandon', logoUrl: null, capped: false });

  // Nothing open, but the client exists: an empty board.
  global.fetch = async (url) => (/_search$/.test(url) ? json(EMPTY) : json([{ id: '492', name: 'Little Caesars Pizza', deleted: false }]));
  assert.deepEqual((await talentreef.fetchJobs('13349')).jobs, []);

  // Nothing open and no such client: permanent.
  global.fetch = async (url) => (/_search$/.test(url) ? json(EMPTY) : json([]));
  await assert.rejects(talentreef.fetchJobs('99999999'), (e) => /TalentReef HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));

  // A vanity alias is resolved first, and its brand filter is sent.
  const bodies = [];
  global.fetch = async (url, init = {}) => {
    if (/\/careerPages\/alias\/sterling-restaurants$/.test(url)) return json(PAGE);
    bodies.push(JSON.parse(init.body));
    return json({ ...SEARCH, hits: { ...SEARCH.hits, total: 2 } });
  };
  assert.equal((await talentreef.fetchJobs('https://apply.jobappnetwork.com/sterling-restaurants/en')).jobs.length, 2);
  assert.deepEqual(bodies[0].query.bool.filter[1], { terms: { 'brand.raw': ["Moe's Southwest Grill"] } });

  global.fetch = async () => json({ errorType: 'invalidPayload', validationFailures: [{ fieldErrorMessage: 'CareerPage with URL alias nope was not found' }] }, 404);
  await assert.rejects(talentreef.fetchJobs('nope-alias'), (e) => /TalentReef HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));

  // The search proxy refusing is a passing fault, whatever its status.
  for (const status of [400, 403]) {
    global.fetch = async () => json({ error: 'x' }, status);
    await assert.rejects(talentreef.fetchJobs('13046'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message), `status ${status}`);
  }
  global.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(talentreef.fetchJobs('13046'), (e) => /TalentReef network error \(retry\)/.test(e.message) && !permanent.test(e.message));
});
