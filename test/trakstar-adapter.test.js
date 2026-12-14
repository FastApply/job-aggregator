'use strict';
/** Trakstar Hire: the offline parts, fixtures trimmed from live answers 2026-12-08 (RideCo, APR). */
process.env.TRAKSTAR_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const trakstar = require('../src/adapters/trakstar');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const OPENINGS = JSON.parse(fixture('trakstar-openings.json'));
const JOB = fixture('trakstar-job.html');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

test('trakstar: the slug is the subdomain, lowercased, from a bare name or a board/job URL', () => {
  assert.equal(trakstar.slugOf('RideCo'), 'rideco');
  assert.equal(trakstar.slugOf('https://RideCo.hire.trakstar.com/jobs/fk0zcqc/'), 'rideco');
  assert.equal(trakstar.slugOf('careers.hire.trakstar.com'), 'careers');
  assert.equal(trakstar.slugOf('https://rideco.recruiterbox.com/'), 'rideco');
  assert.equal(trakstar.careerUrl('RideCo'), 'https://rideco.hire.trakstar.com/');
  assert.throws(() => trakstar.slugOf('jsapi'), /HTTP 404/);
  assert.throws(() => trakstar.slugOf('https://www.hire.trakstar.com/'), /HTTP 404/);
  assert.throws(() => trakstar.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => trakstar.slugOf(''), /HTTP 404/);
});

test('trakstar: an API opening becomes a job with its text, place, team and type', () => {
  const j = trakstar.toJob(OPENINGS.objects[0], 'rideco', { posted_at: '2026-11-04' });
  assert.equal(j.external_id, 'trakstar_fk0zcqc');
  assert.equal(j.title, 'Software Engineer in Algorithms & Optimization');
  assert.equal(j.location, 'Waterloo, Ontario, Canada');
  assert.equal(j.workplace_type, 'remote');
  assert.equal(j.employment_type, 'Full-time');
  assert.equal(j.department, null);
  assert.match(j.description, /^<p dir="ltr">This is an opportunity/);
  assert.equal(j.url, 'https://rideco.hire.trakstar.com/jobs/fk0zcqc/'); // not the mixed-case hosted_url
  assert.equal(j.posted_at, '2026-11-04');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.deepEqual(j.raw_data, { id: 'fk0zcqc', slug: 'rideco', tags: null, close_date: null });
  const c = trakstar.toJob(OPENINGS.objects[2], 'aprco');
  assert.deepEqual([c.title, c.department, c.employment_type, c.location, c.posted_at], ['EMEA Associate Consultant, Integrated', 'Europe, Middle East & Africa', 'Contract', 'London, England, United Kingdom', null]);
  // No remote allowed, an unlisted type, a city-state.
  const o = trakstar.toJob({ id: 'x1', title: 'Cook', allows_remote: false, position_type: 'per_diem', location: { city: 'Singapore', state: '', country: 'Singapore' }, description: '' }, 'acme');
  assert.deepEqual([o.workplace_type, o.employment_type, o.location, o.description], [null, 'per diem', 'Singapore', null]);
  assert.equal(trakstar.openingLocation(null), null);
});

test('trakstar: the posting page gives the date and logo though its JSON-LD is not valid JSON', () => {
  const ld = JOB.match(/ld\+json[^>]*>([\s\S]*?)<\/script>/)[1];
  assert.throws(() => JSON.parse(ld)); // raw line breaks inside the description, as served
  assert.deepEqual(trakstar.parseJobPage(JOB), {
    posted_at: '2026-10-14',
    logoUrl: 'https://d1zx4fn8ox8446.cloudfront.net/filemanager.rboxfile/540c802454b14fb08622d4a2981da97a/RideCo_Trakstar-Logo_Primary.png',
    companyName: 'RideCo',
  });
  assert.deepEqual(trakstar.parseJobPage('<html></html>'), { posted_at: null, logoUrl: null, companyName: null });
});

test('trakstar: fetchJobs pages the API by 100, then reads each posting for its date', async (t) => {
  const seen = [];
  const many = Array.from({ length: 100 }, (_, i) => ({ ...OPENINGS.objects[0], id: `a${i}` }));
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url));
    if (/offset=0$/.test(url)) return json({ meta: { offset: 0, limit: 100, total: 103 }, objects: many });
    if (/offset=100$/.test(url)) return json({ meta: { offset: 100, limit: 100, total: 103 }, objects: OPENINGS.objects });
    if (/\/jobs\/a1\/$/.test(url)) return page('gone', 404);
    return page(JOB);
  });
  const { jobs, meta } = await trakstar.fetchJobs('RideCo');
  assert.equal(seen[0], 'https://jsapi.hire.trakstar.com/v1/openings?client_name=rideco&limit=100&offset=0');
  assert.equal(seen[1], 'https://jsapi.hire.trakstar.com/v1/openings?client_name=rideco&limit=100&offset=100');
  assert.equal(seen[2], 'https://rideco.hire.trakstar.com/jobs/a0/');
  assert.equal(jobs.length, 103);
  assert.equal(new Set(jobs.map((j) => j.external_id)).size, 103);
  assert.equal(jobs[0].posted_at, '2026-10-14');
  assert.equal(jobs[1].posted_at, null); // its page would not load; the job is whole but for the date
  assert.match(jobs[1].description, /This is an opportunity/);
  assert.equal(jobs[102].external_id, 'trakstar_fk0zl59');
  assert.deepEqual(meta, { companyName: 'RideCo', logoUrl: 'https://d1zx4fn8ox8446.cloudfront.net/filemanager.rboxfile/540c802454b14fb08622d4a2981da97a/RideCo_Trakstar-Logo_Primary.png', capped: false });
});

test('trakstar: an empty board is no jobs; an unknown client is a 404; a strange answer is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => json({ meta: { offset: 0, limit: 100, total: 0 }, objects: [] }));
  assert.deepEqual(await trakstar.fetchJobs('trakstar'), { jobs: [], meta: { companyName: null, logoUrl: null, capped: false } });
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ client_name: 'Invalid client name' }, 400));
  await assert.rejects(trakstar.fetchJobs('zz-no-such-board'), /Trakstar HTTP 404 \(not found\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ detail: 'bad request' }, 400));
  await assert.rejects(trakstar.fetchJobs('rideco'), /HTTP 400 \(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => page('<html>Down for maintenance</html>'));
  await assert.rejects(trakstar.fetchJobs('rideco'), /unexpected answer \(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ objects: [] }));
  await assert.rejects(trakstar.fetchJobs('rideco'), /unexpected answer \(retry\)/);
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => { throw new Error('socket hang up'); });
  await assert.rejects(trakstar.fetchJobs('rideco'), /network error \(retry\)/);
});

test('trakstar: a board whose postings are all stored opens one posting page for the logo only when the row has none', async () => {
  const OPENINGS = fs.readFileSync(path.join(__dirname, 'fixtures', 'trakstar-openings.json'), 'utf8');
  const all = new (class extends Set { has() { return true; } })();
  const real = global.fetch;
  let pages = 0;
  global.fetch = async (url) => {
    if (String(url).includes('jsapi.hire.trakstar.com')) return new Response(OPENINGS, { status: 200 });
    pages++;
    return new Response(JOB, { status: 200 });
  };
  try {
    let r = await trakstar.fetchJobs('rideco', { describedIds: all });
    assert.equal(pages, 0);
    assert.equal(r.meta.logoUrl, null);
    r = await trakstar.fetchJobs('rideco', { describedIds: all, needsLogo: true });
    assert.equal(pages, 1);
    assert.match(r.meta.logoUrl, /RideCo_Trakstar-Logo_Primary\.png$/);
    assert.equal(r.meta.companyName, 'RideCo');
  } finally { global.fetch = real; }
});
