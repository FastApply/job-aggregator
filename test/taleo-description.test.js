'use strict';
// Description backfill fixes found on the Taleo backlog, 2026-12-12 (src/tasks/backfill-descriptions.js):
// an unencoded "%" in Taleo's page data, http:// redirects, boards moved to the employer's own
// site (Phenom, Eightfold), Oracle's skipped tenant, iCIMS's closed page, and a fetch without text
// no longer retiring the job.
const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.DATABASE_URL;
process.env.SANDBOX_REJECT = 'off';

const bf = require('../src/tasks/backfill-descriptions');

const DESC = '<p>Ensure customers have a positive shopping experience; up to 100% of working time on the floor.</p>';
const enc = (s) => encodeURIComponent(s).replace(/%25/g, '%').replace(/%3A/g, '%5C:'); // as Taleo writes it
// A Taleo job page: the visible section is an empty template; the text is in initialHistory, twice.
const taleoPage = (desc) => `<html><div class="editablesection"><div class="contentlinepanel"><span class="titlepage"></span>`
  + `<span class="inline">&nbsp;</span><span class="separator">-</span><span class="inline">&nbsp;</span></div></div>`
  + `<div class="staticcontentlinepanel"></div><input type="hidden" id="initialHistory" value="ftlx0!|!descRequisition!|!`
  + `Submission for the position%5C: Retail Associate!|!12345!|!!*!${enc(desc)}!|!!*!${enc(desc)}!|!false!|!true"></html>`;

test('decodeTaleoValue: a bare % no longer drops the text; backslash escapes and Latin-1 bytes', () => {
  assert.equal(bf.decodeTaleoValue('100% coverage%3Cbr%3E'), '100% coverage<br>');
  assert.equal(bf.decodeTaleoValue('line-height%5C:115%;color%5C:red'), 'line-height:115%;color:red');
  assert.equal(bf.decodeTaleoValue('Caf%E9 %C3%A9t%C3%A9 50%'), 'Café été 50%');
  assert.equal(bf.decodeTaleoValue('Job Number%5C: 993959'), 'Job Number: 993959');
});

test('extractTaleoPipeDescription: the text from the page data, once; null for no text', () => {
  const got = bf.extractTaleoPipeDescription(taleoPage(DESC));
  assert.equal(got, DESC);
  assert.equal(bf.extractTaleoPipeDescription(taleoPage('<p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p>')), null);
  assert.equal(bf.extractTaleoPipeDescription('<html>no data</html>'), null);
});

test('extractTaleoDescription: the empty template is not a description', () => {
  assert.equal(bf.extractTaleoDescription(taleoPage(DESC)), null);
  const filled = `<div class="editablesection">${DESC}</div>\n<div class="staticcontentlinepanel">`;
  assert.equal(bf.extractTaleoDescription(filled), DESC);
});

test('extractPhenomDescription: the job from the app data; hits 0 is gone; nothing else is read', () => {
  const page = (hits, job) => `<script>phApp.ddo = {"siteConfig":{"description":"Careers home"},"jobDetail":{"status":200,"hits":${hits},"totalHits":${hits},"data":${job}}};</script>`;
  const json = JSON.stringify({ job: { teamName: 'Clinics', ml_skills: ['x'], jobId: '25021265', description: DESC } });
  assert.equal(bf.extractPhenomDescription(page(1, json)), DESC);
  assert.equal(bf.extractPhenomDescription(page(0, '{}')), 'SKIP');
  assert.equal(bf.extractPhenomDescription('<html>"description":"Careers home"</html>'), null);
});

test('taleoCareerSite: a redirect to the site root keeping only the job number', () => {
  assert.deepEqual(bf.taleoCareerSite(['https://bswhealth.taleo.net/careersection/ex/jobdetail.ftl?job=25021265&lang=en', 'https://jobs.bswhealth.com/?job=25021265&lang=en']),
    { url: 'https://jobs.bswhealth.com/us/en/job/25021265', host: 'jobs.bswhealth.com', job: '25021265' });
  assert.equal(bf.taleoCareerSite(['https://x.taleo.net/careersection/ex/jobdetail.ftl?job=1', 'https://jobs.arup.com/taleo/jobdetails?job=1']), null, 'a job page, not the root');
  assert.equal(bf.taleoCareerSite(['https://x.taleo.net/careersection/ex/jobdetail.ftl?job=1']), null);
});

// A fake web for fetchDescription: url -> { status, location?, body? }. Records what was asked.
function withWeb(routes, fn) {
  const asked = [];
  const real = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    asked.push(u);
    const r = routes[u] || { status: 404, body: 'not found' };
    const headers = new Headers(r.location ? { location: r.location } : {});
    return new Response(r.status >= 300 && r.status < 400 ? null : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body || {})), { status: r.status, headers });
  };
  return Promise.resolve().then(() => fn(asked)).finally(() => { global.fetch = real; });
}

test('Taleo: the page data is read past the empty template', () => withWeb({
  'https://ross.taleo.net/careersection/1/jobdetail.ftl?job=1&lang=en': { status: 200, body: taleoPage(DESC) },
}, async () => {
  assert.equal(await bf.fetchDescription({ id: 1, ats: 'taleo', url: 'https://ross.taleo.net/careersection/1/jobdetail.ftl?job=1&lang=en' }), DESC);
}));

test('Taleo: an http:// redirect is followed over https (SelectMinds)', () => withWeb({
  'https://arupjobs.taleo.net/careersection/ex/jobdetail.ftl?job=N1&lang=en': { status: 302, location: 'http://jobs.arup.com/taleo/jobdetails?job=N1&lang=en' },
  'https://jobs.arup.com/taleo/jobdetails?job=N1&lang=en': { status: 302, location: '/jobs/architect-37880' },
  'https://jobs.arup.com/jobs/architect-37880': { status: 200, body: `<div class="job_description">${DESC}</div>` },
}, async (asked) => {
  assert.equal(await bf.fetchDescription({ id: 1, ats: 'taleo', url: 'https://arupjobs.taleo.net/careersection/ex/jobdetail.ftl?job=N1&lang=en' }), DESC);
  assert.ok(!asked.some((u) => u.startsWith('http:')), asked.join(' '));
}));

test('Taleo: a board moved to a Phenom site is read at /us/en/job/<number>, not its home page', () => withWeb({
  'https://bsw.taleo.net/careersection/ex/jobdetail.ftl?job=25&lang=en': { status: 302, location: 'https://jobs.bsw.test?job=25&lang=en' },
  'https://jobs.bsw.test/?job=25&lang=en': { status: 302, location: '/us/en' },
  'https://jobs.bsw.test/us/en/job/25': { status: 200, body: `phApp.ddo = {"jobDetail":{"status":200,"hits":1,"data":{"job":${JSON.stringify({ description: DESC })}}}}` },
  'https://jobs.bsw.test/us/en/job/26': { status: 410, body: 'gone' },
  'https://bsw.taleo.net/careersection/ex/jobdetail.ftl?job=26&lang=en': { status: 302, location: 'https://jobs.bsw.test?job=26&lang=en' },
}, async (asked) => {
  assert.equal(await bf.fetchDescription({ id: 1, ats: 'taleo', url: 'https://bsw.taleo.net/careersection/ex/jobdetail.ftl?job=25&lang=en' }), DESC);
  assert.ok(!asked.includes('https://jobs.bsw.test/us/en'), 'the home page is not read');
  assert.equal(await bf.fetchDescription({ id: 2, ats: 'taleo', url: 'https://bsw.taleo.net/careersection/ex/jobdetail.ftl?job=26&lang=en' }), 'SKIP', '410 Gone');
}));

test('Taleo: a board moved to an Eightfold site is found by its job number', () => withWeb({
  'https://php.taleo.net/careersection/10/jobdetail.ftl?job=112902&lang=en': { status: 302, location: 'http://careers.ph.test?job=112902&lang=en' },
  'https://careers.ph.test/?job=112902&lang=en': { status: 302, location: '/careers' },
  'https://careers.ph.test/careers': { status: 200, body: '<code id="pcsx-data">{"domain": "ph.test"}</code>' },
  'https://careers.ph.test/api/pcsx/search?domain=ph.test&query=112902&start=0': { status: 200, body: { data: { positions: [{ id: 7, atsJobId: '999' }, { id: 790, atsJobId: '112902' }] } } },
  'https://careers.ph.test/api/pcsx/position_details?position_id=790&domain=ph.test': { status: 200, body: { data: { jobDescription: DESC } } },
}, async () => {
  assert.equal(await bf.fetchDescription({ id: 1, ats: 'taleo', url: 'https://php.taleo.net/careersection/10/jobdetail.ftl?job=112902&lang=en' }), DESC);
}));

test('Taleo: a closed posting\'s page ("no longer available", no data) is gone; an open page is not', () => withWeb({
  'https://cu.taleo.net/careersection/2/jobdetail.ftl?job=1&lang=en': { status: 200,
    body: "<html><script>var msgs=['Return to the previous page','The job is no longer available.','The job description you are trying to view is no longer available.'];</script></html>" },
  'https://cu.taleo.net/careersection/2/jobdetail.ftl?job=2&lang=en': { status: 200,
    body: taleoPage(DESC).replace('</html>', "<script>var m='The job description you are trying to view is no longer available.';</script></html>") },
  'https://cu.taleo.net/careersection/2/jobdetail.ftl?job=3&lang=en': { status: 200, body: '<html>maintenance</html>' },
}, async () => {
  const job = (n) => ({ id: n, ats: 'taleo', url: `https://cu.taleo.net/careersection/2/jobdetail.ftl?job=${n}&lang=en` });
  assert.equal(await bf.fetchDescription(job(1)), 'SKIP');
  assert.equal(await bf.fetchDescription(job(2)), DESC, 'the message bundle on an open page does not close it');
  assert.equal(await bf.fetchDescription(job(3)), null, 'a page that says nothing is not proof');
}));

test('Oracle: no tenant is skipped without asking the API', () => withWeb({
  'https://hcbt.fa.em2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?onlyData=true&expand=all&finder=ById;Id=274506,siteNumber=CX':
    { status: 200, body: { items: [{ ExternalDescriptionStr: DESC }] } },
}, async () => {
  const job = { id: 1, ats: 'oracle', url: 'https://hcbt.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/274506', ats_slug: 'hcbt.em2.CX' };
  assert.equal(await bf.fetchDescription(job), DESC);
}));

test('iCIMS: a closed requisition page ("UNAVAILABLE") is gone; an open one is read', () => withWeb({
  'https://careers-x.icims.com/jobs/18384/job?in_iframe=1': { status: 200, body: '<script type="application/ld+json">{"@type":"JobPosting","description":"UNAVAILABLE"}</script>' },
  'https://careers-x.icims.com/jobs/18385/job?in_iframe=1': { status: 200, body: `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', description: DESC })}</script>` },
}, async () => {
  const job = (n) => ({ id: n, ats: 'icims', external_id: `icims_${n}`, url: `https://careers-x.icims.com/jobs/${n}/coach/job`, ats_slug: 'careers-x' });
  assert.equal(await bf.fetchDescription(job(18384)), 'SKIP');
  assert.equal(await bf.fetchDescription(job(18385)), DESC);
}));

test('a fetch without text neither stores nor retires the job', async () => {
  const calls = [];
  const path = require('node:path');
  const file = require.resolve('../src/tasks/backfill-descriptions');
  const conn = require.resolve(path.join(__dirname, '../src/db/connection'));
  delete require.cache[file];
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: {
    query: async (sql, params) => { calls.push({ sql, params }); return { rows: [], rowCount: 1 }; },
    isPostgres: true, transaction: (fn) => fn({ query: async () => ({ rows: [] }) }), getDb() {}, closeDb: async () => {},
  } };
  const real = global.fetch;
  global.fetch = async () => new Response('<div class="job_description"><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>&nbsp;</p><p>.</p></div>', { status: 200 });
  try {
    const fresh = require(file);
    const r = await fresh.processCandidates('taleo', [{ id: 9, ats: 'taleo', url: 'https://x.taleo.net/careersection/1/jobdetail.ftl?job=9&lang=en', ats_slug: 'x' }], 1);
    assert.equal(r.failed, 1);
    assert.equal(r.skipped, 0);
    assert.ok(!calls.some((c) => /UPDATE jobs/.test(c.sql)), calls.map((c) => c.sql).join('\n'));
  } finally {
    global.fetch = real;
    delete require.cache[file];
    delete require.cache[conn];
  }
});

test('a filled description is stored with its hash, so the enrichment lanes find it', async () => {
  const calls = [];
  const path = require('node:path');
  const file = require.resolve('../src/tasks/backfill-descriptions');
  const conn = require.resolve(path.join(__dirname, '../src/db/connection'));
  delete require.cache[file];
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: {
    query: async (sql, params) => { calls.push({ sql, params }); return { rows: [], rowCount: 1 }; },
    isPostgres: true, transaction: (fn) => fn({ query: async () => ({ rows: [] }) }), getDb() {}, closeDb: async () => {},
  } };
  const real = global.fetch;
  global.fetch = async () => new Response(taleoPage(DESC), { status: 200 });
  try {
    const fresh = require(file);
    const r = await fresh.processCandidates('taleo', [{ id: 9, ats: 'taleo', url: 'https://x.taleo.net/careersection/1/jobdetail.ftl?job=9&lang=en', ats_slug: 'x' }], 1);
    assert.equal(r.filled, 1);
    const w = calls.find((c) => /UPDATE jobs SET description = \?, description_sha1 = \?/.test(c.sql));
    assert.ok(w, calls.map((c) => c.sql).join('\n'));
    assert.deepEqual(w.params, [DESC, require('../src/enrich/description-hash').descriptionSha1(DESC), 9]);
  } finally {
    global.fetch = real;
    delete require.cache[file];
    delete require.cache[conn];
  }
});
