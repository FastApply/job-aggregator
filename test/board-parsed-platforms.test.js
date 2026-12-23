'use strict';
/**
 * Board-pulled postings on the platforms scripts/lib/board-from-url.js names but the mapper's SQL
 * rules file under 'direct' (2026-12-23). Real posting URLs from agg_raw.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boardOnParsedPlatform, PARSED_ATS, PARSED_HOST_SQL_REGEX } = require('../scripts/lib/board-from-url');
const { boardKey } = require('../src/utils/board-key');

const CASES = [
  ['https://paycomonline.net/v4/ats/web.php/portal/e72743af54fd8f64b5bf1a0b98912b71/jobs/145673', 'paycom', 'e72743af54fd8f64b5bf1a0b98912b71'],
  // The older job-detail form names the same board by clientkey.
  ['https://www.paycomonline.net/v4/ats/web.php/jobs/ViewJobDetails?job=545638&clientkey=6AD0D0D38951C4B38249C3FD7C1BACE6', 'paycom', '6ad0d0d38951c4b38249c3fd7c1bace6'],
  ['https://sjobs.brassring.com/TGnewUI/Search/home/HomeWithPreLoad?partnerid=26235&siteid=5374&PageType=JobDetails&jobid=1442079', 'brassring', '26235/5374'],
  ['https://web103.reachmee.com/ext/I003/1907/main?site=8&validator=1f6de90205eaf9c999852393df2f7184&lang=FI',
    'reachmee', 'https://web103.reachmee.com/ext/I003/1907/main?site=8&validator=1f6de90205eaf9c999852393df2f7184&lang=FI'],
  ['https://koch.avature.net/en_US/careers/JobDetail/Fort-Dodge-Iowa-Mechanical-Technician-Intern/190009', 'avature', 'koch/en_US/careers'],
  // Lower-case page word: still Avature, the portal keeps its case.
  ['https://wilsonhcg.avature.net/ctscareers/jobdetail/181906', 'avature', 'wilsonhcg/ctscareers'],
  ['https://aarp.eightfold.ai/careers/job/893377?domain=aarp.org', 'eightfold', 'aarp'],
  ['https://jobs.gem.com/11x-ai/am9icG9zdDq', 'gem', '11x-ai'],
  ['https://careers.kula.ai/acme/123', 'kula', 'acme'],
  ['https://jobs.silkroad.com/Acme/Careers/jobs/1', 'silkroad', 'acme/careers'],
  ['https://cit-logistics.careers-page.com/jobs/0f2c', 'manatal', 'cit-logistics'],
];

test('each parsed-platform posting names its board', () => {
  for (const [url, ats, slug] of CASES) {
    const b = boardOnParsedPlatform(url);
    assert.ok(b, `no board for ${url}`);
    assert.equal(b.ats, ats, url);
    assert.equal(b.slug, slug, url);
    assert.ok(b.careerUrl.startsWith('https://'), url);
  }
});

test('the subdomain Manatal board keeps its own career URL', () => {
  assert.equal(boardOnParsedPlatform('https://cit-logistics.careers-page.com/jobs/0f2c').careerUrl, 'https://cit-logistics.careers-page.com');
});

test('the SQL host filter admits every case (bare host, www removed)', () => {
  const rx = new RegExp(PARSED_HOST_SQL_REGEX);
  for (const [url] of CASES) {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    assert.ok(rx.test(host), host);
  }
  assert.ok(!rx.test('jobs.lever.co'));
  assert.ok(!rx.test('notbrassring.co'));
});

test('only the listed platforms come back: long-tail guesses stay direct', () => {
  assert.equal(boardOnParsedPlatform('https://jobs.lever.co/acme/1'), null);
  assert.equal(boardOnParsedPlatform('https://careers.example.com/job/1'), null);
  assert.equal(boardOnParsedPlatform('https://koch.avature.net/en_US/careers/Login'), null);
  assert.equal(boardOnParsedPlatform('not a url'), null);
  for (const [, ats] of CASES) assert.ok(PARSED_ATS.has(ats));
});

test('boardKey: legacy ReachMee is customer + site, whatever the tail', () => {
  const a = boardKey('reachmee', 'https://web103.reachmee.com/ext/I010/2393/main?site=7&validator=d7355478a633a0344a0c41a4a6f7f705&lang=UK#loc=Karlskoga');
  const b = boardKey('reachmee', 'https://web103.reachmee.com/ext/I010/2393/main?site=7&validator=00000000000000000000000000000000&lang=SE');
  assert.equal(a, 'reachmee|2393/site7');
  assert.equal(a, b);
  assert.notEqual(a, boardKey('reachmee', 'https://web103.reachmee.com/ext/I010/2393/main?site=8&validator=d7355478a633a0344a0c41a4a6f7f705&lang=UK'));
  assert.equal(boardKey('reachmee', 'Coop'), 'reachmee|coop');        // attract board: the org slug
  assert.equal(boardKey('greenhouse', 'Acme'), 'greenhouse|acme');
});
