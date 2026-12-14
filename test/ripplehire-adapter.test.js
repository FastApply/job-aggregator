'use strict';
/** RippleHire: the offline parts, fixtures saved from axisfinance.ripplehire.com 2026-12-14 (company contacts removed). */
process.env.RIPPLEHIRE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const rh = require('../src/adapters/ripplehire');

const fixture = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const LIST = fixture('ripplehire-list.json');
const JOB = fixture('ripplehire-job.json');
const SLUG = 'axisfinance/CfEL0ZX1PsWbRd5YeUE1';
const json = (b, status = 200) => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
async function withFetch(fn, body) {
  const real = global.fetch;
  global.fetch = fn;
  try { return await body(); } finally { global.fetch = real; }
}

test('ripplehire: the slug is tenant/token, from a slug or a career-site URL; the token keeps its case', () => {
  assert.equal(rh.slugOf('AxisFinance/CfEL0ZX1PsWbRd5YeUE1'), SLUG);
  assert.equal(rh.slugOf('https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=DIRECTCHANNEL#apply/job/769450'), SLUG);
  assert.equal(rh.careerUrl(SLUG), 'https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=CAREERSITE');
  assert.equal(rh.slugOf(rh.careerUrl(SLUG)), SLUG);
  assert.equal(rh.slugOf('careers.example.com/AbCdEfGh12'), 'careers.example.com/AbCdEfGh12');
  assert.throws(() => rh.slugOf('axisfinance'), /HTTP 404/);
  assert.throws(() => rh.slugOf('https://axisfinance.ripplehire.com/candidate/'), /HTTP 404/);
});

test('ripplehire: the list reads the job rows and the total', () => {
  const l = rh.parseList(LIST);
  assert.equal(l.total, 238);
  assert.equal(l.rows.length, 4);
  assert.deepEqual(l.rows.map((r) => r.jobSeq), ['784849', '777464', '769450', '767176']);
  assert.equal(l.rows[0].title, 'Senior Relationship Manager:Coverage-Large & Mid Corporate_AFL');
  assert.equal(l.rows[0].location, 'Hyderabad');
  assert.equal(rh.parseList(null), null);
  assert.equal(rh.parseList({ error: 'x' }), null);
});

test('ripplehire: a list row plus its detail becomes a job with HTML text, date and workplace', () => {
  const row = rh.parseList(LIST).rows.find((r) => r.jobSeq === '769450');
  const d = rh.parseJob(JOB);
  assert.equal(d.company.name, 'Axis Finance Limited');
  assert.equal(d.company.code, 'AXISFINANCE');
  const j = rh.toJob(row, SLUG, d.job);
  assert.equal(j.external_id, 'ripplehire_769450');
  assert.equal(j.title, 'Data Engineer:Applications_AFL');
  assert.equal(j.location, 'Mumbai');
  assert.equal(j.url, 'https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=CAREERSITE#detail/job/769450');
  assert.equal(j.posted_at, '2026-10-05');
  assert.equal(j.workplace_type, 'onsite');
  assert.match(j.description, /^<div>/);
  assert.match(j.description, /<\/p>/); // closing tags intact (the XML form loses them)
  assert.match(j.description, /AWS Cloud Engineer/);
  assert.match(j.description, /<h3>Skills<\/h3>[\s\S]*Pyspark/);
  assert.equal(j.raw_data.experience, '2 - 5 Years');
  assert.equal(rh.toJob(row, SLUG, null).description, null);
});

test('ripplehire: small parsers', () => {
  assert.equal(rh.parseDate('05-Oct-2026'), '2026-10-05');
  assert.equal(rh.parseDate('5-Jan-2027'), '2027-01-05');
  assert.equal(rh.parseDate('2026-10-05'), null);
  assert.equal(rh.workplaceOf('Work From Office'), 'onsite');
  assert.equal(rh.workplaceOf('Work From Home'), 'remote');
  assert.equal(rh.workplaceOf('Hybrid'), 'hybrid');
  assert.equal(rh.workplaceOf('Contract'), null);
});

test('ripplehire: fetchJobs pages, keeps only career-site jobs, names the employer, and returns stored postings seen-only', async () => {
  const internal = { ...LIST, jobVoList: LIST.jobVoList.map((r, i) => (i === 0 ? { ...r, allowCareerSite: 'N' } : r)) };
  const forms = [];
  let details = 0;
  const r = await withFetch(async (url, init) => {
    const u = String(url);
    assert.equal(init.headers.accept, 'application/json');
    if (u.includes('candidatejobdetail')) { details++; return json(JOB); }
    const page = JSON.parse(new URLSearchParams(init.body).get('careerSiteUrlParams')).page;
    forms.push(page);
    return json(page === 0 ? internal : { ...LIST, jobVoList: [] });
  }, () => rh.fetchJobs(SLUG, { describedIds: new Set(['ripplehire_777464']) }));
  assert.deepEqual(forms, [0, 1]);
  assert.equal(r.jobs.length, 3); // one internal row dropped
  assert.ok(!r.jobs.some((j) => j.external_id === 'ripplehire_784849'));
  assert.equal(r.jobs.find((j) => j.external_id === 'ripplehire_777464').seenOnly, true);
  assert.equal(details, 2);
  assert.equal(r.meta.companyName, 'Axis Finance Limited');
  assert.equal(r.meta.logoUrl, 'https://axisfinance.ripplehire.com/candidate/getcandidatelogo/socialMediaLogoImage/axis-finance-logo-200px-5Oave.jpg/AXISFINANCE');
  assert.equal(r.meta.capped, false);
});

test('ripplehire: a rejected token is a permanent miss; any other failure is retried', async () => {
  const fast = (fn) => withFetch(fn, async () => {
    const real = global.setTimeout;
    global.setTimeout = (f) => real(f, 0);
    try { return await rh.fetchJobs(SLUG); } finally { global.setTimeout = real; }
  });
  await assert.rejects(() => fast(async () => new Response('An unexpected error occurred', { status: 500 })), /RippleHire HTTP 404 \(not found\): token rejected/);
  await assert.rejects(() => fast(async () => new Response('<html>down for maintenance</html>', { status: 200 })), /unexpected page \(retry\)/);
  await assert.rejects(() => fast(async () => new Response('Bad gateway', { status: 502 })), /HTTP 502 on page 0 \(retry\)/);
});

test('ripplehire: fetchDescription reads a posting URL; a closed posting or another URL is SKIP', async () => {
  const url = 'https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=CAREERSITE#detail/job/769450';
  assert.match(await withFetch(async (u) => { assert.match(String(u), /jobSeq=769450/); return json(JOB); }, () => rh.fetchDescription(url)), /AWS Cloud Engineer/);
  assert.equal(await withFetch(async () => json({ ...JOB, jobVO: { ...JOB.jobVO, jobStatus: 'CLOSED' } }), () => rh.fetchDescription(url)), 'SKIP');
  assert.equal(await rh.fetchDescription('https://axisfinance.ripplehire.com/candidate/'), 'SKIP');
});
