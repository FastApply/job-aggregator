'use strict';
/** Phenom career sites: the offline parts, fixtures trimmed from live answers 2026-12-08 (careers.adobe.com/us/en). */
process.env.PHENOMPEOPLE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const phenom = require('../src/adapters/phenompeople');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const SEARCH = fixture('phenompeople-search.html');
const WIDGET = JSON.parse(fixture('phenompeople-widget.json'));
const JOB = fixture('phenompeople-job.html');
const LD_ONLY = fixture('phenompeople-job-jsonld-only.html');

test('phenompeople: the slug is host/country/lang, from a bare slug or a search-results / job URL; a host alone is refused', () => {
  assert.equal(phenom.slugOf('careers.adobe.com/us/en'), 'careers.adobe.com/us/en');
  assert.equal(phenom.slugOf('https://Careers.Adobe.com/us/en/search-results?from=10&s=1'), 'careers.adobe.com/us/en');
  assert.equal(phenom.slugOf('https://careers.justeattakeaway.com/global/en/job/R_047933/Some-Title'), 'careers.justeattakeaway.com/global/en');
  assert.equal(phenom.slugOf('careers.phenom.com/us/en/'), 'careers.phenom.com/us/en');
  assert.equal(phenom.careerUrl('careers.adobe.com/us/en'), 'https://careers.adobe.com/us/en/search-results');
  for (const junk of ['', 'adobe', 'careers.adobe.com', 'careers.adobe.com/search-results', 'bad slug!/us/en', 'cdn.phenompeople.com/us/en', 'https://www.phenom.com/us/en']) {
    assert.throws(() => phenom.slugOf(junk), /Phenom HTTP 404 \(not found\)/, junk);
  }
});

test('phenompeople: a search-results page gives its rows and the total from phApp.ddo; a strange page gives null', () => {
  const p = phenom.parseListPage(SEARCH);
  assert.equal(p.total, 272);
  assert.deepEqual(p.jobs.map((j) => [j.jobId, j.jobSeqNo, j.title]), [
    ['R171588', 'ADOBUSR171588EXTERNALENUS', 'Senior Manager, Legal Operations'],
    ['R169581', 'ADOBUSR169581EXTERNALENUS', 'Principal Architect'],
  ]);
  assert.equal(phenom.siteName(SEARCH), 'Adobe');
  assert.equal(phenom.parseListPage('<html><body>Just a moment...</body></html>'), null);
  assert.equal(phenom.parseListPage('<script>phApp.ddo = {"siteConfig":{}};</script>'), null);
});

test('phenompeople: the /widgets refineSearch answer reads the same way', () => {
  const w = phenom.parseWidget(WIDGET);
  assert.equal(w.total, 272);
  assert.deepEqual(w.jobs.map((j) => j.jobSeqNo), ['ADOBUSR173423EXTERNALENUS', 'ADOBUSR172780EXTERNALENUS']);
  assert.equal(phenom.parseWidget({ refineSearch: { status: 500 } }), null);
  assert.equal(phenom.parseWidget({}), null);
});

test('phenompeople: a row and its posting page become a job with the HTML text, every location and an ISO date', () => {
  const row = phenom.parseListPage(SEARCH).jobs[0];
  const d = phenom.parseJobPage(JOB);
  assert.match(d.description, /^<p><b>The Opportunity<\/b><\/p>/);
  const j = phenom.toJob(row, 'careers.adobe.com/us/en', d);
  assert.equal(j.external_id, 'phenompeople_ADOBUSR171588EXTERNALENUS');
  assert.equal(j.title, 'Senior Manager, Legal Operations');
  assert.equal(j.location, 'San Jose, California, United States of America / Seattle, Washington, United States of America / New York, New York, United States of America / San Francisco, California, United States of America');
  assert.equal(j.department, 'Design');
  assert.equal(j.employment_type, 'Full time');
  assert.equal(j.workplace_type, null);
  assert.equal(j.url, 'https://careers.adobe.com/us/en/job/R171588/Senior-Manager-Legal-Operations');
  assert.equal(j.posted_at, '2026-09-18T00:00:00.000+00:00');
  assert.equal(j.description, d.description);
  assert.equal(j.raw_data.source_ats, 'WORKDAY');
  assert.match(j.raw_data.apply_url, /^https:\/\/adobe\.wd5\.myworkdayjobs\.com\//);
});

test('phenompeople: a page with only the JSON-LD gives the unescaped text; a row alone stands on its own; a closed posting is null', () => {
  const d = phenom.parseJobPage(LD_ONLY);
  assert.match(d.description, /^<p><b>The Opportunity<\/b><\/p>/);
  assert.doesNotMatch(d.description, /&lt;p&gt;/);
  const bare = phenom.toJob({ jobId: 'R1', title: 'Engineer, Platform (Remote)', location: 'Lehi, Utah, United States of America', type: 'Full time', remote: 'Yes' }, 'careers.adobe.com/us/en', null);
  assert.deepEqual([bare.external_id, bare.location, bare.description, bare.posted_at, bare.workplace_type, bare.url],
    ['phenompeople_careers.adobe.com_R1', 'Lehi, Utah, United States of America', null, null, 'remote', 'https://careers.adobe.com/us/en/job/R1/Engineer-Platform-Remote']);
  assert.equal(phenom.parseJobPage('<script>phApp.ddo = {"jobDetail":{"status":200,"data":{"job":{}}}};</script>'), null);
});
