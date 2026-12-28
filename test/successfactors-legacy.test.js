const test = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../src/adapters/successfactors');

test('older portal: the board is "<portal host>/<company id>", company id kept as written', () => {
  assert.deepEqual(sf.legacyBoard('career5.successfactors.eu/BoehringerPRD'), { host: 'career5.successfactors.eu', company: 'BoehringerPRD' });
  assert.deepEqual(sf.legacyBoard('https://Career41.sapsf.com/teradynein'), { host: 'career41.sapsf.com', company: 'teradynein' });
  // A Career Site Builder host is not a portal, whatever its path.
  assert.equal(sf.legacyBoard('jobs.grainger.com'), null);
  assert.equal(sf.legacyBoard('jobs.grainger.com/job'), null);
});

test('older portal: a posting link names the board', () => {
  const b = sf.legacyBoardFromUrl('https://career55.sapsf.eu/career?career_job_req_id=6063&career_ns=job_listing&company=telecommun&rcm_site_locale=de_DE');
  assert.deepEqual(b, { host: 'career55.sapsf.eu', company: 'telecommun' });
  assert.equal(sf.legacyCareerUrl(b), 'https://career55.sapsf.eu/career?company=telecommun');
  assert.equal(sf.legacyBoardFromUrl('https://career5.successfactors.eu/login?company=x'), null);
  assert.equal(sf.legacyBoardFromUrl('https://careers.capgemini.com/job/Paris/123/?company=x'), null);
});

test('older portal: the XML feed gives id, title, text, date and a link to the job', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Job-Listing>
<Job>
<JobTitle><![CDATA[Associate Consumer Care R&amp;D]]></JobTitle>
<Job-Description><![CDATA[<p>We are Reckitt.</p><p>Location: Hull, United Kingdom</p>]]></Job-Description>
<ReqId>89538</ReqId>
<Posted-Date>12/15/2026</Posted-Date>
</Job>
<Job>
<JobTitle><![CDATA[No date]]></JobTitle>
<Job-Description><![CDATA[<p>Text</p>]]></Job-Description>
<ReqId>7</ReqId>
<Posted-Date></Posted-Date>
</Job>
<Job><JobTitle><![CDATA[Repeat]]></JobTitle><ReqId>7</ReqId></Job>
</Job-Listing>`;
  const jobs = sf.parseLegacyXml(xml, { host: 'career2.successfactors.eu', company: 'reckittb01' });
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Associate Consumer Care R&D');
  assert.equal(jobs[0].external_id, 'successfactors_reckittb01_89538');
  assert.equal(jobs[0].url, 'https://career2.successfactors.eu/career?company=reckittb01&career_ns=job_listing&career_job_req_id=89538');
  assert.equal(jobs[0].posted_at, '2026-12-15T00:00:00.000Z');
  assert.match(jobs[0].description, /We are Reckitt/);
  assert.equal(jobs[1].posted_at, null);
});

test('older portal: the job page gives the place and the date', () => {
  const several = `<div tabindex="0">Requisition ID&nbsp;<b>136362</b>&nbsp;-&nbsp;Posted&nbsp;<b id='postedOnDate'></b>&nbsp;-&nbsp;<b>Ho Chi Minh City</b><span class="jobMFieldContent" id="span_location_obj" onkeydown="javascript:handleKeyDown('span_location_obj',['Ho Chi Minh City','Hanoi'], event)"> More (1)</span></div>
<input type="hidden" id="postedOnFastDate" value="1797321479000" />`;
  assert.deepEqual(sf.parseLegacyDetail(several), { location: 'Ho Chi Minh City; Hanoi', posted_at: '2026-12-15T07:57:59.000Z' });
  // Country, region, city, then the department: the place stops where the department starts.
  const fields = `<div tabindex="0">Requisition ID&nbsp;<b>340816</b>&nbsp;-&nbsp;Posted&nbsp;<b id='postedOnDate'></b>&nbsp;-&nbsp;<b>China</b>&nbsp;-&nbsp;<b>Shanghai</b>&nbsp;-&nbsp;<b>Shanghai</b>&nbsp;-&nbsp;<b>Business Development & Strategy</b>&nbsp;-&nbsp;<b>Integration & Alliances</b></div>`;
  assert.equal(sf.parseLegacyDetail(fields).location, 'Shanghai, China');
  const none = `<div tabindex="0">Requisition ID&nbsp;<b>5264</b>&nbsp;-&nbsp;Posted&nbsp;<b id='postedOnDate'></b></div>`;
  assert.deepEqual(sf.parseLegacyDetail(none), { location: null, posted_at: null });
});

const feed = (...pairs) => sf.parseLegacyXml(`<Job-Listing><Job><JobTitle>T</JobTitle><Job-Description><![CDATA[<p>x</p>]]></Job-Description><ReqId>1</ReqId>${
  pairs.map(([l, v]) => `<mfield1><label><![CDATA[${l}]]></label><value><![CDATA[${v}]]></value></mfield1>`).join('')}</Job></Job-Listing>`, { host: 'career2.successfactors.eu', company: 'x' })[0].location;

test('older portal: the feed\'s labelled fields give the place', () => {
  assert.equal(feed(['Job Category', 'R&amp;D'], ['Country/Area', 'China'], ['state/province', 'Beijing|Jiangsu']), 'Beijing, China; Jiangsu, China');
  assert.equal(feed(['Posting City', 'Seoul'], ['Posting State', 'Seoul'], ['Posting Country', 'Korea, Republic of']), 'Seoul, Korea, Republic of');
  assert.equal(feed(['Location (State/Province)', 'London'], ['Posting Location City', 'Croydon'], ['Country', 'United Kingdom']), 'Croydon, London, United Kingdom');
  assert.equal(feed(['Posting Country:State', 'France'], ['Pay Grade', 'MM2']), 'France');
  assert.equal(feed(['City', '[[mfield3]]'], ['Location', 'Other/Not Applicable'], ['Country', 'Poland']), 'Poland');
  assert.equal(feed(['Work Location Type', 'On-site'], ['State/Province/County', 'N/A'], ['Region', 'National']), null);
});

test('older portal: labelled values that are not places are passed over on the job page', () => {
  const page = `<div>Requisition ID&nbsp;<b>1</b>&nbsp;-&nbsp;Posted&nbsp;<b id='postedOnDate'></b>&nbsp;-&nbsp;<b>Permanent</b>&nbsp;-&nbsp;<b>'s-Gravenzande (NL10_0001)</b></div>`;
  assert.equal(sf.parseLegacyDetail(page, ['Permanent']).location, "'s-Gravenzande");
  const units = page.replace('Permanent', 'Protective Materials');
  assert.equal(sf.parseLegacyDetail(units, [], 'Netherlands').location, "'s-Gravenzande");
});
