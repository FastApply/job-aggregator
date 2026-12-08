'use strict';
/**
 * Recooty: the offline parts. The list fixture is the live markup of a board row (Gururo, read in a
 * browser 2026-12-08); the job fixture is a shortened JobPosting JSON-LD in the shape the live page prints
 * it, raw line breaks inside the description included. Fields other than description are illustrative.
 */
process.env.RECOOTY_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const recooty = require('../src/adapters/recooty');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('recooty-list.html');
const JOB = fixture('recooty-job.html');
const SLUG = 'gururo-private-limited';

test('recooty: the slug is the company path, from a bare name or a board or job URL', () => {
  assert.equal(recooty.slugOf('Gururo-Private-Limited'), SLUG);
  assert.equal(recooty.slugOf(`https://jobs.recooty.com/${SLUG}/cloud-solutions-gu285`), SLUG);
  assert.equal(recooty.careerUrl(SLUG), `https://jobs.recooty.com/${SLUG}`);
  assert.throws(() => recooty.slugOf('jobfeed'), /HTTP 404/);
  assert.throws(() => recooty.slugOf('bad slug!'), /HTTP 404/);
});

test('recooty: a board page gives each posting once, with its place, type and level', () => {
  assert.deepEqual(recooty.parseListPage(LIST, SLUG), [
    { path: 'cloud-solutions-gu285', title: 'Cloud Solutions', place: '[REMOTE]', type: 'Full Time', level: 'Entry Level' },
    { path: 'it-infrastructure-and-cybersecurity-gu284', title: 'IT Infrastructure & Cybersecurity', place: '[REMOTE]', type: 'Full Time', level: 'Entry Level' },
  ]);
  assert.equal(recooty.isBoardPage(LIST), true);
  assert.deepEqual(recooty.boardMeta(LIST), { companyName: 'Gururo', logoUrl: null });
});

test('recooty: a posting JSON-LD with raw line breaks is still read, and becomes a job', () => {
  const p = recooty.parsePosting(JOB);
  assert.equal(p['@type'], 'JobPosting');
  const j = recooty.toJob(recooty.parseListPage(LIST, SLUG)[0], SLUG, p);
  assert.equal(j.external_id, 'recooty_gururo-private-limited_gu285');
  assert.equal(j.title, 'Cloud Solutions');
  assert.equal(j.url, `https://jobs.recooty.com/${SLUG}/cloud-solutions-gu285`);
  assert.equal(j.workplace_type, 'remote');
  assert.equal(j.location, 'Singapore, SG');
  assert.equal(j.employment_type, 'Full-time');
  assert.match(j.description, /Cloud Solutions Associate/);
  const bare = recooty.toJob(recooty.parseListPage(LIST, SLUG)[1], SLUG, null);
  assert.deepEqual([bare.location, bare.employment_type, bare.description], [null, 'Full Time', null]);
});

test('recooty: a Cloudflare challenge is reported as a retry error, never as an empty board', async () => {
  const real = global.fetch;
  try {
    global.fetch = async () => new Response('<html><head><title>Just a moment...</title></head></html>', { status: 403 });
    await assert.rejects(() => recooty.fetchJobs(SLUG), /Cloudflare challenge.*\(retry\)/);
    global.fetch = async (url) => new Response(String(url).includes('page=1') ? LIST.replace(/<ul class="pagination">[\s\S]*?<\/ul>/, '<ul class="pagination"></ul>') : JOB, { status: 200 });
    const r = await recooty.fetchJobs(SLUG);
    assert.equal(r.jobs.length, 2);
    assert.equal(r.meta.companyName, 'Gururo');
  } finally { global.fetch = real; }
});
