'use strict';
/** Dayforce and Manatal: the offline parts, shapes taken from live answers 2026-10-23. */
const test = require('node:test');
const assert = require('node:assert/strict');
const dayforce = require('../src/adapters/dayforce');
const manatal = require('../src/adapters/manatal');

const posting = {
  clientNamespace: 'gaylor', jobBoardId: 1, jobPostingId: 4297, jobReqId: 1651,
  jobTitle: ' Bilingual Skilled Trades Recruiter ', jobDescription: '<p>Bilingual English/Spanish is preferred</p>',
  hasVirtualLocation: false, postingStartTimestampUTC: '2026-10-21T05:00:00+00:00', postingExpiryTimestampUTC: null, isEvergreen: false,
  postingLocations: [
    { formattedAddress: 'Atlanta, GA, USA', isoCountryCode: 'US', stateCode: 'GA', cityName: 'Atlanta' },
    { formattedAddress: 'Nashville, TN, USA', isoCountryCode: 'US', stateCode: 'TN', cityName: 'Nashville' },
    { formattedAddress: 'Atlanta, GA, USA', isoCountryCode: 'US', stateCode: 'GA', cityName: 'Atlanta' },
  ],
};

test('dayforce: slug is a namespace, with a career-site code when it is not CANDIDATEPORTAL', () => {
  assert.deepEqual(dayforce.parseSlug('Gaylor'), { ns: 'gaylor', board: 'CANDIDATEPORTAL' });
  assert.deepEqual(dayforce.parseSlug('sobeys/SobeysRSCExternalSite'), { ns: 'sobeys', board: 'SOBEYSRSCEXTERNALSITE' });
  assert.throws(() => dayforce.parseSlug('no such/board/x'), /HTTP 404/);
});

test('dayforce: a search posting becomes a job', () => {
  const j = dayforce.toJob(posting, 'gaylor', 'CANDIDATEPORTAL', { enableApplyWithoutAccount: true });
  assert.equal(j.external_id, 'dayforce_4297');
  assert.equal(j.title, 'Bilingual Skilled Trades Recruiter');
  assert.equal(j.location, 'Atlanta, GA, USA / Nashville, TN, USA');
  assert.equal(j.workplace_type, null);
  assert.equal(j.url, 'https://jobs.dayforcehcm.com/en-US/gaylor/CANDIDATEPORTAL/jobs/4297');
  assert.equal(j.posted_at, '2026-10-21T05:00:00+00:00');
  assert.equal(j.raw_data.apply_without_account, true);
  assert.equal(dayforce.toJob({ ...posting, hasVirtualLocation: true }, 'gaylor', 'CANDIDATEPORTAL', null).workplace_type, 'remote');
});

test('manatal: a list row becomes a job; salary only when the employer shows it', () => {
  const row = { id: 2019501, hash: 'QV9649YR', position_name: 'Back End Software Engineer', description: '<p>x</p>',
    country: 'United States', state: 'Maryland', city: 'Annapolis Junction', location_display: 'Annapolis Junction, Maryland, United States',
    is_salary_visible: false, salary_min: 90000, salary_max: 120000, currency_code: 'USD', organization_name: 'Acme' };
  const j = manatal.toJob(row, 'cruitzi');
  assert.equal(j.external_id, 'manatal_2019501');
  assert.equal(j.url, 'https://www.careers-page.com/cruitzi/job/QV9649YR');
  assert.equal(j.location, 'Annapolis Junction, Maryland, United States');
  assert.equal(j.salary_min, null);
  assert.equal(j.raw_data.hiring_company, 'Acme');
  const paid = manatal.toJob({ ...row, is_salary_visible: true }, 'cruitzi');
  assert.deepEqual([paid.salary_min, paid.salary_max, paid.salary_currency], [90000, 120000, 'USD']);
  assert.equal(manatal.locationOf({ city: 'Austin', state: 'Texas', country: '' }), 'Austin, Texas');
  assert.throws(() => manatal.slugOf('bad slug!'), /HTTP 404/);
});


// Subdomain boards ({slug}.careers-page.com), 2026-12-21: two list templates, a posting with JSON-LD
// and one without (Mamo), trimmed from live pages.
const SUB_LIST_A = `<article class="mb-3 job-card"><div class="title-wrap">
  <a href="/jobs/1DD0C40B-21cd-4595-950b-5179594e9792" class="job-title-link d-inline-flex" data-job-id="1DD0C40B-21cd-4595-950b-5179594e9792"
     data-job-title="Engineering Talent Pool &mdash; Manufacturing " data-job-city="Calumpit" data-job-country="Philippines" >
  <h6 class="job-title">Engineering Talent Pool</h6></a></div>
  <a class="btn" href="jobs/1dd0c40b-21cd-4595-950b-5179594e9792/refer" data-job-id="1dd0c40b-21cd-4595-950b-5179594e9792">Refer</a></article>`;
const SUB_LIST_B = `<article class="job-card box-shadow-bg"><header class="jobs-header-row">
  <a href="/jobs/5732e40b-44f5-48a6-84f1-294d106b62b3" class="job-title-link" data-job-id="5732e40b-44f5-48a6-84f1-294d106b62b3" data-job-title="Risk Operations Associate" data-job-post-index="1" >
  <h2 class="jobs-title"> Risk Operations Associate </h2></a></header></article>`;
const SUB_POSTING_LD = `<html><head><title>Operations Manager | CNS Group</title>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'http://schema.org', '@type': 'JobPosting', title: 'Operations Manager',
    hiringOrganization: { '@type': 'Organization', name: 'CNS Group Limited', sameAs: 'https://cnsgroup.africa/', logo: 'https://d3neddlj774jsy.cloudfront.net/media/clients/709515/logo.png' },
    datePosted: '2026-12-21T01:38:33.320010+00:00', description: '<p>Runs daily operations &amp; reporting.</p>',
    jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: 'Dar es Salaam', addressCountry: 'Tanzania' } },
    employmentType: 'FULL_TIME',
  })}</script></head><body></body></html>`;
const SUB_POSTING_PLAIN = `<html><head><title>Risk Operations Associate | Mamo</title></head><body>
  <h5>Job Description:</h5><div class="text-heading-color mt-4 job-post-description"><p>At the heart of every decision is trust.</p><div><ul><li>Monitor transactions</li></ul></div></div>
  <div class="job-description-buttom">Apply</div></body></html>`;

test('manatal subdomain: list rows from either template, one per posting, ids lower-cased', () => {
  const a = manatal.parseSubList(SUB_LIST_A);
  assert.deepEqual(a, [{ id: '1dd0c40b-21cd-4595-950b-5179594e9792', title: 'Engineering Talent Pool — Manufacturing', location: 'Calumpit, Philippines' }]);
  const b = manatal.parseSubList(SUB_LIST_B);
  assert.deepEqual(b, [{ id: '5732e40b-44f5-48a6-84f1-294d106b62b3', title: 'Risk Operations Associate', location: null }]);
  assert.deepEqual(manatal.parseSubList('<html>no jobs</html>'), []);
});

test('manatal subdomain: a posting with JSON-LD becomes a full job', () => {
  const row = { id: '6ffbed78-bc67-49c6-a01e-e5aa4e3c7175', title: 'list title', location: null };
  const j = manatal.toSubJob(row, 'cnsgroup', manatal.parsePosting(SUB_POSTING_LD));
  assert.equal(j.external_id, 'manatal_6ffbed78-bc67-49c6-a01e-e5aa4e3c7175');
  assert.equal(j.title, 'Operations Manager');
  assert.equal(j.location, 'Dar es Salaam, Tanzania');
  assert.equal(j.employment_type, 'Full-time');
  assert.equal(j.posted_at, '2026-12-21T01:38:33.320010+00:00');
  assert.equal(j.description, '<p>Runs daily operations & reporting.</p>');
  assert.equal(j.url, 'https://cnsgroup.careers-page.com/jobs/6ffbed78-bc67-49c6-a01e-e5aa4e3c7175');
  assert.equal(j.raw_data.hiring_company, 'CNS Group Limited');
});

test('manatal subdomain: a posting without JSON-LD keeps the list row and the page text', () => {
  assert.equal(manatal.parsePosting(SUB_POSTING_PLAIN), null);
  const text = manatal.pageDescription(SUB_POSTING_PLAIN);
  assert.equal(text, '<p>At the heart of every decision is trust.</p><div><ul><li>Monitor transactions</li></ul></div>');
  assert.equal(manatal.pageCompany(SUB_POSTING_PLAIN), 'Mamo');
  const j = manatal.toSubJob(manatal.parseSubList(SUB_LIST_B)[0], 'mamo', null, text);
  assert.equal(j.title, 'Risk Operations Associate');
  assert.equal(j.description, text);
  assert.equal(j.posted_at, null);
});

test('manatal: fetchDescription only fetches subdomain posting URLs', async () => {
  assert.equal(await manatal.fetchDescription('https://www.careers-page.com/mercor/job/ABC123'), 'SKIP');
  assert.equal(await manatal.fetchDescription('https://www.careers-page.com/jobs/5732e40b-44f5-48a6-84f1-294d106b62b3'), 'SKIP');
  assert.equal(await manatal.fetchDescription('not a url'), 'SKIP');
});

test('manatal subdomain: the board logo comes off the list page', () => {
  const hdr = '<a href="/"><img src="https://d3neddlj774jsy.cloudfront.net/media/clients/126873/career_page/logos/d7361467.png" alt="Company Logo" class="logo"/></a>';
  assert.equal(manatal.listLogo(hdr + SUB_LIST_A), 'https://d3neddlj774jsy.cloudfront.net/media/clients/126873/career_page/logos/d7361467.png');
  assert.equal(manatal.listLogo('<img src="/static/x.png" alt="Company Logo" class="logo"/>'), null);
  assert.equal(manatal.listLogo(SUB_LIST_B), null);
});

test('manatal subdomain: a crawl reads list pages only and leaves the text to the backfill', async (t) => {
  const asked = [];
  const logo = '<img src="https://d3neddlj774jsy.cloudfront.net/logo.png" alt="Company Logo" class="logo"/>';
  t.mock.method(global, 'fetch', async (url) => {
    asked.push(String(url));
    const html = /\?page=1$/.test(url) ? logo + SUB_LIST_A : '<html></html>';
    return { status: 200, text: async () => html };
  });
  const { jobs, meta } = await manatal.fetchSubdomainJobs('cnsgroup');
  assert.deepEqual(asked, ['https://cnsgroup.careers-page.com/?page=1', 'https://cnsgroup.careers-page.com/?page=2']);
  assert.ok(jobs.length > 0);
  for (const j of jobs) {
    assert.equal(j.description, null);
    assert.match(j.url, /^https:\/\/cnsgroup\.careers-page\.com\/jobs\/[0-9a-f-]{36}$/);
  }
  assert.equal(meta.logoUrl, 'https://d3neddlj774jsy.cloudfront.net/logo.png');
  assert.equal(meta.subdomain, true);
});
