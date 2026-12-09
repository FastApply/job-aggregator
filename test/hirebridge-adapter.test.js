'use strict';
/** Hirebridge: the offline parts, fixture trimmed from the live API 2026-12-08 (cid 7747 Out West Restaurant Group, cid 8389 Traffic Planning and Design). */
process.env.HIREBRIDGE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const hirebridge = require('../src/adapters/hirebridge');

const LISTINGS = fs.readFileSync(path.join(__dirname, 'fixtures', 'hirebridge-listings.json'), 'utf8');
const rows = () => hirebridge.parseListings(LISTINGS);
const json = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

test('hirebridge: the slug is the cid, from a bare number, a career center URL or a posting URL', () => {
  assert.equal(hirebridge.slugOf('7747'), '7747');
  assert.equal(hirebridge.slugOf(' 07747 '), '7747');
  assert.equal(hirebridge.slugOf('https://recruit.hirebridge.com/v3/CareerCenter/v2/?cid=7039&bid=4'), '7039');
  assert.equal(hirebridge.slugOf('https://recruit.hirebridge.com/v3/careercenter/v2/details.aspx?jid=663817&cid=7747&locvalue=1125&bid=1'), '7747');
  assert.equal(hirebridge.slugOf('http://recruit.hirebridge.com/v3/application/AppLink.aspx?cid=7747&jid=663817&bid=1'), '7747');
  assert.equal(hirebridge.careerUrl('7747'), 'https://recruit.hirebridge.com/v3/CareerCenter/v2/?cid=7747');
  assert.throws(() => hirebridge.slugOf('outback'), /HTTP 404/);
  assert.throws(() => hirebridge.slugOf('https://recruit.hirebridge.com/v3/CareerCenter/v2/'), /HTTP 404/);
  assert.throws(() => hirebridge.slugOf('https://example.com/?cid=7747'), /HTTP 404/);
  assert.throws(() => hirebridge.slugOf(''), /HTTP 404/);
});

test('hirebridge: the API answers a JSON string holding the array; anything else is retried', () => {
  assert.equal(rows().length, 6);
  assert.deepEqual(hirebridge.parseListings('"[]"'), []);
  assert.deepEqual(hirebridge.parseListings('[]'), []);
  assert.throws(() => hirebridge.parseListings('<html>Service Unavailable</html>'), /\(retry\)/);
  assert.throws(() => hirebridge.parseListings('{"Message":"An error has occurred."}'), /\(retry\)/);
});

test('hirebridge: a posting open at several locations is one job', () => {
  const groups = hirebridge.groupRows(rows());
  assert.deepEqual(groups.map((g) => g.length), [1, 1, 3, 1]);
  const j = hirebridge.toJob(groups[2], '8389');
  assert.equal(j.external_id, 'hirebridge_899408');
  assert.equal(j.title, 'Structural Engineer');
  assert.equal(j.department, 'Structures');
  for (const place of ['Bethlehem, PA, US', 'Harrisburg, PA, US', 'Newark, DE, US']) assert.ok(j.location.split(' / ').includes(place), place);
  assert.equal(new Set(j.location.split(' / ')).size, j.location.split(' / ').length);
  assert.deepEqual(j.raw_data.locvalues, ['1016', '1019', '1054']);
  assert.equal(j.url, 'https://recruit.hirebridge.com/v3/careercenter/v2/details.aspx?jid=899408&cid=8389');
});

test('hirebridge: a row becomes a job with its text, pay from the wage notice and a date', () => {
  const [busser, manager] = hirebridge.groupRows(rows()).map((g) => hirebridge.toJob(g, '7747'));
  assert.equal(busser.external_id, 'hirebridge_664829');
  assert.equal(busser.title, 'Busser');
  assert.equal(busser.department, 'BOH');
  assert.equal(busser.location, 'Arcadia, CA, US');
  assert.equal(busser.employment_type, 'Part Time');
  assert.deepEqual([busser.salary_min, busser.salary_max, busser.salary_currency, busser.salary_interval], [16.9, 16.9, 'USD', 'hour']);
  assert.equal(busser.posted_at, '2023-11-14T00:00:00.000Z');
  assert.equal(busser.url, 'https://recruit.hirebridge.com/v3/careercenter/v2/details.aspx?jid=664829&cid=7747');
  assert.match(busser.description, /^<p>/);
  assert.deepEqual([busser.raw_data.business_unit, busser.raw_data.bid, busser.raw_data.wage_notice], ['Outback Steakhouse', '1', '$16.90-$16.90 Plus Tips']);
  assert.deepEqual([manager.salary_min, manager.salary_max, manager.salary_interval], [57784, 60000, 'year']);
  // Skills with real text are appended to the description; an empty "<p>&nbsp;</p>" is not.
  assert.match(manager.description, /RESTAURANT MANAGER/);
  assert.match(manager.description, /Physical Requirements/);
  assert.doesNotMatch(busser.description, /<p>&nbsp;<\/p>$/);
});

test('hirebridge: a remote-only posting has no place; "WFH Flexible" reads as hybrid', () => {
  const j = hirebridge.toJob(hirebridge.groupRows(rows())[3], '8389');
  assert.equal(j.external_id, 'hirebridge_902776');
  assert.equal(j.location, null);
  assert.equal(j.workplace_type, 'hybrid');
  const remote = hirebridge.toJob({ joblistid: '1', jobtitle: 'Planner', joblocname: 'Remote', location: { name: 'Remote', city: '', state: 'PA', country: 'US', isremote: true } }, '8389');
  assert.deepEqual([remote.location, remote.workplace_type, remote.description, remote.salary_min, remote.posted_at], [null, 'remote', null, null, null]);
  assert.equal(hirebridge.placeOf({ name: 'NYC Midtown', city: '', state: '', country: '' }), 'NYC Midtown');
});

test('hirebridge: wage notices and dates', () => {
  assert.deepEqual(hirebridge.parsePay('$16.90-$19.00'), { min: 16.9, max: 19, currency: 'USD', interval: 'hour' });
  assert.deepEqual(hirebridge.parsePay('$57,784 - $60,000'), { min: 57784, max: 60000, currency: 'USD', interval: 'year' });
  assert.deepEqual(hirebridge.parsePay('$500 a shift'), { min: 500, max: 500, currency: 'USD', interval: null });
  assert.deepEqual(hirebridge.parsePay('Depends on experience'), { min: null, max: null, currency: null, interval: null });
  assert.equal(hirebridge.isoDate('11/3/2023'), '2023-11-03T00:00:00.000Z');
  assert.equal(hirebridge.isoDate(''), null);
});

test('hirebridge: fetchJobs asks the API once and names the company', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => { seen.push(String(url)); return json(LISTINGS); });
  const { jobs, meta } = await hirebridge.fetchJobs('https://recruit.hirebridge.com/v3/CareerCenter/v2/?cid=7747');
  assert.deepEqual(seen, ['https://hbapi.hirebridge.com/careercenter/v2/GetJobListings?cid=7747&language=en&startrow=1&endrow=5000']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['hirebridge_664829', 'hirebridge_723674', 'hirebridge_899408', 'hirebridge_902776']);
  assert.deepEqual(meta, { companyName: 'Out West Restaurant Group', logoUrl: null, capped: false });
});

test('hirebridge: "[]" is an empty board when the career center exists, and 404 when it does not', async (t) => {
  const page = (body, status, headers = {}) => new Response(body, { status, headers });
  t.mock.method(global, 'fetch', async (url) => (/hbapi/.test(url) ? json('"[]"') : page('<form name="aspnetForm" id="aspnetForm"></form>', 200)));
  assert.deepEqual((await hirebridge.fetchJobs('8169')).jobs, []);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/hbapi/.test(url) ? json('"[]"') : page('', 302, { location: '/v3/Error/404.aspx' })));
  await assert.rejects(hirebridge.fetchJobs('99999999'), /Hirebridge HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async (url) => (/hbapi/.test(url) ? json('"[]"') : page('<html>Maintenance</html>', 200)));
  await assert.rejects(hirebridge.fetchJobs('8169'), (e) => /\(retry\)/.test(e.message) && !/404 \(not found\)/.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json('nonsense'));
  await assert.rejects(hirebridge.fetchJobs('7747'), /unexpected answer \(retry\)/);
});
