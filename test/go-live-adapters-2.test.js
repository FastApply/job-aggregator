'use strict';
/** The second go-live review (2026-12-12): softgarden, CSOD, ApplicantPro/isolved, Paycor, PageUp, First, Hirebridge. */
for (const n of ['SOFTGARDEN', 'CSOD', 'APPLICANTPRO', 'ISOLVED', 'PAYCOR', 'PAGEUP', 'FIRSTSTAGE', 'HIREBRIDGE']) process.env[`${n}_GAP_MS`] = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { getAdapter } = require('../src/adapters');
const { LATER_TEXT_ATS } = require('../src/utils/job-text');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const html = (b, status = 200) => new Response(b, { status, headers: { 'content-type': 'text/html' } });
async function withFetch(fn, body) {
  const real = global.fetch;
  global.fetch = fn;
  try { return await body(); } finally { global.fetch = real; }
}
const ALL = new (class extends Set { has() { return true; } })();
const PER_POSTING = ['softgarden', 'csod', 'applicantpro', 'isolved', 'paycor', 'pageup', 'firststage'];

test('review 2: a posting whose page could not be read is stored and filled later, and stored postings are not read again', () => {
  for (const ats of PER_POSTING) {
    assert.ok(LATER_TEXT_ATS.has(ats), ats);
    assert.equal(typeof getAdapter(ats).fetchDescription, 'function', ats);
    assert.equal(getAdapter(ats).wantsStoredState, true, ats);
  }
  for (const ats of ['softgarden', 'applicantpro', 'isolved', 'firststage']) assert.equal(getAdapter(ats).boardLogo, true, ats);
  assert.ok(getAdapter('hirebridge').fetchTimeoutMs >= 5 * 60 * 1000);
});

test('review 2: Paycor and PageUp return stored postings seen-only and open no posting page for them', async () => {
  let pages = 0;
  const paycor = await withFetch(async (url) => {
    if (/JobIntroduction/.test(url)) { pages++; return html(fixture('paycor-job.html')); }
    return html(fixture('paycor-list.html'));
  }, () => getAdapter('paycor').fetchJobs('0123456789abcdef0123456789abcdef', { describedIds: ALL }));
  assert.ok(paycor.jobs.length > 0);
  assert.ok(paycor.jobs.every((j) => j.seenOnly === true));
  assert.equal(pages, 0);

  pages = 0;
  const pageup = await withFetch(async (url) => {
    if (/\/job\/\d+/.test(url)) { pages++; return html(fixture('pageup-job.html')); }
    return html(fixture('pageup-list.html'));
  }, () => getAdapter('pageup').fetchJobs('873/cw/en-us', { describedIds: ALL }));
  assert.ok(pageup.jobs.length > 0);
  assert.ok(pageup.jobs.every((j) => j.seenOnly === true && /^pageup_\d+_\d+$/.test(j.external_id)));
  assert.equal(pages, 0);
});

test('review 2: the crawl stops when the crawler gives up on the board', async () => {
  const ac = new AbortController();
  ac.abort();
  await withFetch(async () => html(fixture('paycor-list.html')), async () => {
    await assert.rejects(getAdapter('paycor').fetchJobs('0123456789abcdef0123456789abcdef', { signal: ac.signal }), /aborted \(retry\)/);
  });
});

test('review 2: a page that is not a posting is retried by the backfill, not retired', async () => {
  const notAPosting = '<html><body>Something else entirely</body></html>';
  await withFetch(async () => html(notAPosting), async () => {
    await assert.rejects(getAdapter('softgarden').fetchDescription('https://acme.softgarden.io/job/123'), /unexpected page \(retry\)/);
    await assert.rejects(getAdapter('pageup').fetchDescription('https://careers.pageuppeople.com/873/cw/en-us/job/123'), /unexpected page \(retry\)/);
    await assert.rejects(getAdapter('firststage').fetchDescription('https://acme.firststage.co/jobs/AbCdEf1234/view'), /unexpected page \(retry\)/);
  });
});

test('review 2: CSOD keeps a list stub out of the description so the advert is read later', () => {
  const csod = getAdapter('csod');
  const board = { tenant: 't', site: '1', corp: 't', cultureName: 'en-US' };
  const row = { requisitionId: 5, displayJobTitle: 'Nurse', locations: [], externalDescription: 'See next page.' };
  assert.equal(csod.toJob(row, null, board).description, null);
  const full = 'Provide direct patient care in a busy unit. '.repeat(8);
  assert.match(csod.toJob({ ...row, externalDescription: full }, null, board).description, /patient care/);
});

test('review 2: First marks a board short only when rows fall well below its "N jobs open"', async () => {
  const board = fixture('firststage-board.html');
  const n = getAdapter('firststage').parseBoard(board).length;
  const first = getAdapter('firststage');
  const withCount = (count) => board.replace(/<h2\b([^>]*)>\s*\d+\s+jobs?\s+open\s*<\/h2>/gi, `<h2$1>${count} jobs open</h2>`);
  let r = await withFetch(async () => html(withCount(n + 1)), () => first.fetchJobs('agilitygwg', { describedIds: ALL }));
  assert.equal(r.meta.capped, false);
  r = await withFetch(async () => html(withCount(n * 2)), () => first.fetchJobs('agilitygwg', { describedIds: ALL }));
  assert.equal(r.meta.capped, true);
});
