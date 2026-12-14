'use strict';
/**
 * Cornerstone OnDemand career sites: the offline parts. Fixtures trimmed from live answers 2026-12-08
 * (utdgohcm/4, State of Utah: the career-site HTML with its visitor token replaced by a made-up one,
 * 3 of 165 search rows, one advert cut short).
 */
process.env.CSOD_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const csod = require('../src/adapters/csod');

const read = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const HOME = read('csod-home.html');
const SEARCH = JSON.parse(read('csod-search.json'));
const AD = JSON.parse(read('csod-ad.json'));

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const BOARD = { tenant: 'utdgohcm', site: '4', corp: 'utdgohcm', cultureName: 'en-US' };

test('csod: the slug is "{tenant}/{siteId}", from that form, a career-site URL or a posting URL', () => {
  assert.equal(csod.slugOf('utdgohcm/4'), 'utdgohcm/4');
  assert.equal(csod.slugOf('UTDGOHCM:04'), 'utdgohcm/4');
  assert.equal(csod.slugOf('https://utdgohcm.csod.com/ux/ats/careersite/4/home?c=utdgohcm'), 'utdgohcm/4');
  assert.equal(csod.slugOf('https://louisiana.csod.com/ux/ats/careersite/1/home/requisition/4615?c=louisiana'), 'louisiana/1');
  assert.equal(csod.slugOf('https://cornerstone.csod.com/ats/careersite/search.aspx?site=2&c=cornerstone'), 'cornerstone/2');
  assert.equal(csod.careerUrl('utdgohcm/4'), 'https://utdgohcm.csod.com/ux/ats/careersite/4/home?c=utdgohcm');
  // A tenant without a site number names no board.
  assert.throws(() => csod.slugOf('utdgohcm'), /CSOD HTTP 404 \(not found\)/);
  assert.throws(() => csod.slugOf('https://utdgohcm.csod.com/'), /HTTP 404/);
  assert.throws(() => csod.slugOf('https://www.csod.com/ux/ats/careersite/1/home'), /HTTP 404/);
  assert.throws(() => csod.slugOf('bad slug!/1'), /HTTP 404/);
  assert.throws(() => csod.slugOf(''), /HTTP 404/);
});

test('csod: the career-site HTML carries the visitor context; a page without one, or one naming a foreign API host, gives none', () => {
  const ctx = csod.parseContext(HOME);
  assert.match(ctx.token, /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual({ ...ctx, token: 'x' }, { token: 'x', corp: 'utdgohcm', cultureId: 1, cultureName: 'en-US', cloud: 'https://us.api.csod.com/' });
  assert.equal(csod.parseContext('<html><body>Down for maintenance</body></html>'), null);
  assert.equal(csod.parseContext('<script>csod.context={"corp":"x","endpoints":{"cloud":"https://us.api.csod.com/"}};</script>'), null);
  assert.equal(csod.parseContext('<script>csod.context={"corp":"x","token":"a.b.c","endpoints":{"cloud":"https://evil.example/"}};</script>'), null);
  // Braces inside strings do not end the object early.
  const odd = csod.parseContext('<script>csod.context={"corp":"x}{","token":"a.b.c","cultureID":7,"cultureName":"fr-FR","endpoints":{"cloud":"https://eu-fra.api.csod.com/"}};</script>');
  assert.deepEqual(odd, { token: 'a.b.c', corp: 'x}{', cultureId: 7, cultureName: 'fr-FR', cloud: 'https://eu-fra.api.csod.com/' });
});

test('csod: the search body is the page\'s own, with no filters set', () => {
  assert.deepEqual(csod.searchBody('4', csod.parseContext(HOME), 2), {
    careerSiteId: 4, careerSitePageId: 4, pageNumber: 2, pageSize: 50, cultureId: 1, searchText: '', cultureName: 'en-US',
    states: [], countryCodes: [], cities: [], placeID: '', radius: null, postingsWithinDays: null,
    customFieldCheckboxKeys: [], customFieldDropdowns: [], customFieldRadios: [],
  });
});

test('csod: a search answer gives its rows and the total; anything else is not an empty board', () => {
  const { total, rows } = csod.parseSearch(SEARCH);
  assert.equal(total, 165);
  assert.deepEqual(rows.map((r) => r.requisitionId), [3415, 3410, 3407]);
  assert.deepEqual(csod.parseSearch({ status: 'Success', data: { totalCount: 0, requisitions: [] } }), { total: 0, rows: [] });
  for (const bad of [null, {}, { status: 'Error', data: null }, 'no Authorization header found']) {
    assert.throws(() => csod.parseSearch(bad), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  }
});

test('csod: a row with its advert becomes a job with the advert as its text', () => {
  const row = csod.parseSearch(SEARCH).rows[1];
  const ad = csod.parseAd(AD);
  assert.deepEqual([ad.reqRef, ad.office, ad.description], ['req3410', 'Loa Maintenance Station 276 North Main', '<p>See next page.</p><p>&nbsp;</p>']);
  const j = csod.toJob(row, ad, BOARD);
  assert.equal(j.external_id, 'csod_utdgohcm_3410');
  assert.equal(j.title, 'Transportation Technician I/II - Loa');
  assert.equal(j.location, 'Loa, UT, US');
  assert.equal(j.workplace_type, null);
  assert.equal(j.url, 'https://utdgohcm.csod.com/ux/ats/careersite/4/home/requisition/3410?c=utdgohcm');
  assert.equal(j.posted_at, '2026-12-07T00:00:00.000Z');
  // The advert, not the "See next page." stub.
  assert.equal(j.description, ad.ad);
  assert.match(j.description, /UDOT_Logo_Blue\.png/);
  assert.deepEqual(j.raw_data, { id: 3410, tenant: 'utdgohcm', site: 4, req: 'req3410', office: 'Loa Maintenance Station 276 North Main', closes: '2026-12-21T00:00:00.000Z' });
  assert.equal(csod.parseAd({ status: 200, data: [] }), null);
  assert.equal(csod.parseAd(null), null);
});

test('csod: a row whose advert was not read keeps the list\'s plain text; dates are read only in the en-US form', () => {
  const row = csod.parseSearch(SEARCH).rows[0];
  const j = csod.toJob(row, null, BOARD);
  assert.deepEqual([j.title, j.location, j.raw_data.req], ['Recreational Therapist II', 'American Fork, UT, US', null]);
  assert.match(j.description, /^<p>Key responsibilities and day to day responsibilities/);
  assert.doesNotMatch(j.description.slice(3, -4), /[<>]/);
  assert.equal(csod.toJob({ requisitionId: 9, displayJobTitle: 'X', locations: [], externalDescription: ' ' }, null, BOARD).description, null);
  assert.equal(csod.usDate('1/31/2027'), '2027-01-31T00:00:00.000Z');
  assert.equal(csod.usDate('31/1/2027'), null);
  assert.equal(csod.usDate('07/12/2026', 'en-GB'), null);
  assert.equal(csod.usDate(''), null);
  // Several places, and a home-based role posted under a "Remote" city.
  assert.equal(csod.rowLocation({ locations: [{ city: 'Salt Lake City', state: 'UT', country: 'US' }, { city: 'Ogden', state: 'UT', country: 'US' }, { city: 'Ogden', state: 'UT', country: 'US' }] }), 'Salt Lake City, UT, US / Ogden, UT, US');
  const remote = csod.toJob({ requisitionId: 11942, displayJobTitle: 'Director', locations: [{ city: 'Remote', state: '', country: 'US' }] }, null, { ...BOARD, tenant: 'cornerstone', site: '2', corp: 'cornerstone' });
  assert.deepEqual([remote.location, remote.workplace_type, remote.external_id], ['Remote, US', 'remote', 'csod_cornerstone_11942']);
});

test('csod: fetchJobs opens the site for its token, pages the search with it, reads each advert, and classifies failures', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const token = csod.parseContext(HOME).token;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`);
    if (url === 'https://utdgohcm.csod.com/ux/ats/careersite/4/home?c=utdgohcm') { assert.equal(init.headers.authorization, undefined); return html(HOME); }
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    if (url === 'https://us.api.csod.com/rec-job-search/external/jobs') return json({ ...SEARCH, data: { ...SEARCH.data, totalCount: 3 } });
    if (/\/JobRequisitions\/3410\?/.test(url)) return json(AD);
    return json({ status: 200, data: [] });
  };
  const out = await csod.fetchJobs('utdgohcm/4');
  assert.deepEqual(calls, [
    'GET https://utdgohcm.csod.com/ux/ats/careersite/4/home?c=utdgohcm',
    'POST https://us.api.csod.com/rec-job-search/external/jobs',
    'GET https://utdgohcm.csod.com/Services/API/ATS/CareerSite/4/JobRequisitions/3415?useMobileAd=false&cultureId=1',
    'GET https://utdgohcm.csod.com/Services/API/ATS/CareerSite/4/JobRequisitions/3410?useMobileAd=false&cultureId=1',
    'GET https://utdgohcm.csod.com/Services/API/ATS/CareerSite/4/JobRequisitions/3407?useMobileAd=false&cultureId=1',
  ]);
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['csod_utdgohcm_3415', 'csod_utdgohcm_3410', 'csod_utdgohcm_3407']);
  assert.match(out.jobs[1].description, /UDOT_Logo_Blue/);
  assert.match(out.jobs[0].description, /^<p>Key responsibilities/);
  assert.deepEqual(out.meta, { companyName: null, logoUrl: null, capped: false });

  // A site number the tenant does not have sends the visitor to /ui/error: permanent.
  global.fetch = async () => html('', 302, { location: 'https://utdgohcm.csod.com/ui/error' });
  await assert.rejects(csod.fetchJobs('utdgohcm/99'), (e) => /CSOD HTTP 404 \(not found\)/.test(e.message) && permanent.test(e.message));

  // Any other redirect, a page with no context, a refused search, or no network: all passing.
  global.fetch = async () => html('', 302, { location: 'https://utdgohcm.csod.com/login' });
  await assert.rejects(csod.fetchJobs('utdgohcm/98'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  global.fetch = async () => html('<html><body>Down for maintenance</body></html>');
  await assert.rejects(csod.fetchJobs('utdgohcm/97'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  for (const status of [400, 401, 403]) {
    global.fetch = async (url) => (/\/home\?c=/.test(url) ? html(HOME) : json({ message: 'x' }, status));
    await assert.rejects(csod.fetchJobs('utdgohcm/96'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message), `status ${status}`);
  }
  global.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(csod.fetchJobs('nosuchtenant/1'), (e) => /CSOD network error \(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('csod: fetchDescription reads one advert with the site\'s token; anything that is not a posting URL is SKIP', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async (url) => (/\/home\?c=/.test(url) ? html(HOME) : json(AD));
  assert.match(await csod.fetchDescription('https://utdgohcm.csod.com/ux/ats/careersite/5/home/requisition/3410?c=utdgohcm'), /UDOT_Logo_Blue/);
  global.fetch = async () => json({ status: 200, data: [] });
  assert.equal(await csod.fetchDescription('https://utdgohcm.csod.com/ux/ats/careersite/5/home/requisition/1?c=utdgohcm'), 'SKIP');
  assert.equal(await csod.fetchDescription('https://example.com/ux/ats/careersite/4/home/requisition/1'), 'SKIP');
  global.fetch = async () => json({ message: 'x' }, 403);
  await assert.rejects(csod.fetchDescription('https://utdgohcm.csod.com/ux/ats/careersite/5/home/requisition/1?c=utdgohcm'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
});

test('csod: an advert answer that is not the advert shape is retried, not retired', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async (url) => (/\/home\?c=/.test(url) ? html(HOME) : json({ unexpected: true }));
  await assert.rejects(csod.fetchDescription('https://utdgohcm.csod.com/ux/ats/careersite/5/home/requisition/7?c=utdgohcm'), /unexpected advert answer \(retry\)/);
});
