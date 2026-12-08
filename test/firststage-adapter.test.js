'use strict';
/** First (firststage.co): the offline parts, fixtures trimmed from live pages 2026-12-08 (Agility GWG, Quantum Base). */
process.env.FIRSTSTAGE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const firststage = require('../src/adapters/firststage');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD = fixture('firststage-board.html');
const BOARD_LOCATIONS = fixture('firststage-board-locations.html');
const JOB = fixture('firststage-job.html');
const JOB_RANGE = fixture('firststage-job-range.html');

test('firststage: the slug is the subdomain, from a bare name, a board URL or a posting URL', () => {
  assert.equal(firststage.slugOf('Agility-GWG'), 'agility-gwg');
  assert.equal(firststage.slugOf('https://agility-gwg.firststage.co/jobs/bD7hZJYQlf/view?layout=list'), 'agility-gwg');
  assert.equal(firststage.slugOf('quantumbase.firststage.co/jobs'), 'quantumbase');
  assert.equal(firststage.slugOf('firststage'), 'firststage'); // First's own board
  assert.equal(firststage.careerUrl('quantumbase'), 'https://quantumbase.firststage.co/jobs');
  assert.throws(() => firststage.slugOf('https://auth.firststage.co/login'), /HTTP 404/);
  assert.throws(() => firststage.slugOf('demo'), /HTTP 404/); // the vendor's Acme Limited demo board
  assert.throws(() => firststage.slugOf('bad slug!'), /HTTP 404/);
});

test('firststage: a board grouped by category gives each posting once, with its tags and its first category', () => {
  assert.equal(firststage.openCount(BOARD), 80);
  assert.deepEqual(firststage.parseBoard(BOARD), [
    { id: 'bD7hZJYQlf', title: 'Accounts & Audit Senior Bradford', location: 'Bradford', employment: 'full time', workplace: 'onsite', department: 'Accounts' },
    // Listed under Accounts and again under Finance.
    { id: 'wA5iU2cZgA', title: 'Assistant Accountant', location: 'Carlisle', employment: 'full time', workplace: 'onsite', department: 'Accounts' },
    { id: 'HoGmFDm4sR', title: 'Commercial Finance Analyst', location: 'Salford', employment: 'full time', workplace: 'onsite', department: 'Finance' },
    // The catch-all "Other" group is not a department.
    { id: 'kezoHKbHA6', title: 'Accounts Senior', location: 'Birmingham', employment: 'full time', workplace: 'onsite', department: null },
  ]);
  assert.deepEqual(firststage.boardMeta(BOARD), { companyName: 'Agility GWG', logoUrl: 'https://d1veki9ug7drtq.cloudfront.net/org-logo/yOza8ubK4I/0F2AmadfVv.jpg' });
});

test('firststage: a board without categories is grouped by location, which is not a department', () => {
  assert.equal(firststage.openCount(BOARD_LOCATIONS), 1);
  assert.deepEqual(firststage.parseBoard(BOARD_LOCATIONS), [
    { id: '55aZWkTViO', title: 'Lead Mobile Engineer', location: 'Lancaster, UK', employment: 'full time', workplace: 'hybrid', department: null },
  ]);
  assert.deepEqual(firststage.boardMeta(BOARD_LOCATIONS), { companyName: 'Quantum Base', logoUrl: 'https://d1veki9ug7drtq.cloudfront.net/org-logo/quantumbase/PyCi8xx8f1.png' });
  assert.equal(firststage.isBoardPage(BOARD_LOCATIONS), true);
  assert.equal(firststage.isBoardPage('<html><head><title>Page not found | First</title></head><body><h1>We can&#x27;t find that page</h1></body></html>'), false);
  assert.equal(firststage.openCount('<h2 class="x">0 jobs open</h2>'), 0);
});

test('firststage: a posting page JSON-LD becomes a job; the pay unit is read off the page', () => {
  const j = firststage.toJob(firststage.parseBoard(BOARD)[0], 'agility-gwg', firststage.parsePosting(JOB), firststage.payInterval(JOB));
  assert.equal(j.external_id, 'firststage_bD7hZJYQlf');
  assert.equal(j.title, 'Accounts & Audit Senior Bradford');
  assert.equal(j.department, 'Accounts');
  assert.equal(j.location, 'Bradford');
  assert.equal(j.workplace_type, 'onsite');
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [45000, 45000, 'GBP', 'year']);
  assert.equal(j.posted_at, '2025-11-04T09:09:40.393Z');
  assert.equal(j.url, 'https://agility-gwg.firststage.co/jobs/bD7hZJYQlf/view');
  assert.match(j.description, /^<p>I have a fantastic opportunity/);
  assert.equal(j.description.length, 1724);
  assert.deepEqual(j.raw_data, { id: 'bD7hZJYQlf', slug: 'agility-gwg', hiring_company: 'Agility GWG' });
});

test('firststage: a pay range, and a row whose posting page was not read', () => {
  const j = firststage.toJob(firststage.parseBoard(BOARD_LOCATIONS)[0], 'quantumbase', firststage.parsePosting(JOB_RANGE), firststage.payInterval(JOB_RANGE));
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [80000, 90000, 'GBP', 'year']);
  assert.deepEqual([j.location, j.workplace_type, j.department], ['Lancaster, UK', 'hybrid', null]);
  assert.equal(j.description.length, 6506);
  const bare = firststage.toJob(firststage.parseBoard(BOARD)[2], 'agility-gwg', null);
  assert.deepEqual([bare.title, bare.location, bare.employment_type, bare.description, bare.salary_min, bare.salary_interval, bare.posted_at],
    ['Commercial Finance Analyst', 'Salford', 'Full-time', null, null, null, null]);
  assert.equal(firststage.parsePosting('<html><body>nothing</body></html>'), null);
  assert.equal(firststage.payInterval('<html><body>nothing</body></html>'), null);
});
