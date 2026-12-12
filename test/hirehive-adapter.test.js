'use strict';
/** HireHive: the offline parts, fixtures trimmed from live /api/v2/jobs answers 2026-12-08 (Catalyx, DataSpace, Nuritas). */
process.env.HIREHIVE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const hirehive = require('../src/adapters/hirehive');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const JOBS = JSON.parse(fixture('hirehive-jobs.json'));
const EMPTY = fixture('hirehive-empty.json');

const crawler = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crawl-companies-local.js'), 'utf8');
const permanent = new RegExp(crawler.match(/const isPermanentError = \(msg\) => \/(.+)\/i\.test/)[1], 'i');

const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

test('hirehive: the slug is the subdomain, from a bare name, a board URL or a posting URL', () => {
  assert.equal(hirehive.slugOf('Catalyx'), 'catalyx');
  assert.equal(hirehive.slugOf('https://catalyx.hirehive.com/'), 'catalyx');
  assert.equal(hirehive.slugOf('https://engineers-without-borders-usa.hirehive.com/corporate-philanthropy-officer-denver-F3gd9E'), 'engineers-without-borders-usa');
  assert.equal(hirehive.slugOf('nuritas.hirehive.com/job/84121/molecular-biologist-dublin'), 'nuritas');
  assert.equal(hirehive.careerUrl('catalyx'), 'https://catalyx.hirehive.com/');
  assert.throws(() => hirehive.slugOf('www'), /HTTP 404/);
  assert.throws(() => hirehive.slugOf('https://accounts.hirehive.com/connect/authorize'), /HTTP 404/);
  assert.throws(() => hirehive.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => hirehive.slugOf(''), /HTTP 404/);
});

test('hirehive: an API item becomes a job keyed on the code its public URL ends with', () => {
  const j = hirehive.toJob(JOBS.items[0], 'catalyx');
  assert.equal(j.external_id, 'hirehive_jlCdka');
  assert.equal(j.title, 'Laboratory Systems Integration Specialist');
  assert.equal(j.location, 'Cork, Ireland');
  assert.equal(j.employment_type, 'Contract');
  assert.equal(j.department, null);
  assert.equal(j.url, 'https://catalyx.hirehive.com/laboratory-systems-integration-specialist-cork-jlCdka');
  assert.equal(j.posted_at, '2026-12-07T15:45:43.96Z');
  assert.match(j.description, /^<p>Catalyx is seeking a Lab Systems Integration Specialist/);
  // A "none" compensation tier is no pay, not zero.
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.raw_data.experience, null); // "NA"
});

test('hirehive: pay tiers, state and category are read', () => {
  const ranged = hirehive.toJob(JOBS.items[1], 'dataspace');
  assert.deepEqual([ranged.salary_min, ranged.salary_max, ranged.salary_currency, ranged.salary_interval], [160000, 200000, 'USD', 'year']);
  assert.equal(ranged.location, 'Chicago or New York, NY, United States');
  assert.equal(ranged.department, 'Vantage Risk');
  assert.equal(ranged.employment_type, 'Full Time');
  assert.equal(ranged.raw_data.pay_note, 'Benefits including 401k with a 5% match and unlimited PTO');
  assert.equal(ranged.raw_data.experience, 'Senior');
  // A fixed rate has a min only: it is both ends.
  const fixed = hirehive.toJob(JOBS.items[2], 'dataspace');
  assert.deepEqual([fixed.salary_min, fixed.salary_max, fixed.salary_interval], [100, 100, 'hour']);
  assert.deepEqual(hirehive.payOf(null), { min: null, max: null, currency: null, interval: null });
  assert.equal(hirehive.codeOf('job_F32p9E'), 'F32p9E');
  // A posting with no hosted_url still gets a link that opens (/job/{code} 301s to the posting).
  const bare = hirehive.toJob({ id: 'job_abc123', title: ' Remote Engineer ', location: 'Remote', country: { name: 'Ireland', code: 'IE' } }, 'catalyx');
  assert.deepEqual([bare.title, bare.url, bare.workplace_type, bare.description, bare.posted_at], ['Remote Engineer', 'https://catalyx.hirehive.com/job/abc123', 'remote', null, null]);
});

test('hirehive: fetchJobs walks the pages the API reports', async (t) => {
  const seen = [];
  t.mock.method(global, 'fetch', async (url) => {
    seen.push(String(url).replace('https://dataspace.hirehive.com', ''));
    if (/page=1&/.test(url)) return json({ meta: { ...JOBS.meta, has_next_page: true }, items: JOBS.items.slice(0, 2) });
    if (/page=2&/.test(url)) return json({ meta: { ...JOBS.meta, page: 2 }, items: JOBS.items.slice(1) }); // one repeated
    throw new Error(`unexpected ${url}`);
  });
  const { jobs, meta } = await hirehive.fetchJobs('https://dataspace.hirehive.com/');
  assert.deepEqual(seen, ['/api/v2/jobs?page=1&page_size=100', '/api/v2/jobs?page=2&page_size=100']);
  assert.deepEqual(jobs.map((j) => j.external_id), ['hirehive_jlCdka', 'hirehive_PsiCoO', 'hirehive_F32p9E']);
  assert.deepEqual(meta, { capped: false });
});

test('hirehive: an empty board is no jobs, not an error', async (t) => {
  t.mock.method(global, 'fetch', async () => json(EMPTY));
  assert.deepEqual((await hirehive.fetchJobs('nuritas')).jobs, []);
});

test('hirehive: an unknown board is permanent; anything else is retried', async (t) => {
  t.mock.method(global, 'fetch', async () => json({ message: 'Company not found' }, 404));
  await assert.rejects(hirehive.fetchJobs('zz-no-such-board'), (e) => permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json('<html>Down for maintenance</html>'));
  await assert.rejects(hirehive.fetchJobs('catalyx'), (e) => /\(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json({ jobs: [] }));
  await assert.rejects(hirehive.fetchJobs('catalyx'), (e) => /unexpected answer \(retry\)/.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => json('', 403));
  await assert.rejects(hirehive.fetchJobs('catalyx'), (e) => /HTTP 403 \(retry\)/.test(e.message) && !permanent.test(e.message));
  t.mock.restoreAll();
  t.mock.method(global, 'fetch', async () => { throw new Error('socket hang up'); });
  await assert.rejects(hirehive.fetchJobs('catalyx'), (e) => /network error \(retry\)/.test(e.message));
});

test('hirehive: the home page header gives the logo link (quotes percent-encoded) and the company name', () => {
  const withLogo = `<title>Careers | Jobs at Dataspace</title>
    <a href="/" title="Dataspace">
      <img class="hh-company-logo max-h-16" src="https://storage.hirehive.com/user/Company_10101/575adbe6ae08c0d2.png?sv=2024-05-04&amp;st=2026-12-12T09%3A37%3A40Z&amp;se=2027-03-12T09%3A37%3A40Z&amp;sr=b&amp;sp=r&amp;rscd=inline%3Bfilename%3D&quot;575adbe6ae08c0d2.png&quot;&amp;sig=qr0vZYQcaUipAOE3P5UIPbX9v659FpU%2FTRJ6%2FCmrN3M%3D" alt="Dataspace Logo">
    </a>`;
  assert.deepEqual(hirehive.parseHome(withLogo), {
    logoUrl: 'https://storage.hirehive.com/user/Company_10101/575adbe6ae08c0d2.png?sv=2024-05-04&st=2026-12-12T09%3A37%3A40Z&se=2027-03-12T09%3A37%3A40Z&sr=b&sp=r&rscd=inline%3Bfilename%3D%22575adbe6ae08c0d2.png%22&sig=qr0vZYQcaUipAOE3P5UIPbX9v659FpU%2FTRJ6%2FCmrN3M%3D',
    companyName: 'Dataspace',
  });
  // A board without a logo names itself in the same header slot.
  assert.deepEqual(hirehive.parseHome('<header><div class="flex flex-1">\n  <h2 class="hh-company-logo">The Misch Group</h2></div></header>'), { logoUrl: null, companyName: 'The Misch Group' });
  assert.deepEqual(hirehive.parseHome('<html></html>'), { logoUrl: null, companyName: null });
  assert.equal(hirehive.boardLogo, true);
});
