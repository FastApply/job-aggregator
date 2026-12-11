'use strict';
/** What the 2026-12-11 go-live review fixed in the adapters whose apply automation is being released. */
for (const n of ['POLYMER', 'DOVER', 'GOHIRE', 'HIRINGTHING', 'PHENOMPEOPLE', 'WERECRUIT']) process.env[`${n}_GAP_MS`] = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { getAdapter } = require('../src/adapters');
const { LATER_TEXT_ATS } = require('../src/utils/job-text');

const AXOFT = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'polymer-list-axoft.json'), 'utf8'));
const html = (b, status = 200) => new Response(b, { status, headers: { 'content-type': 'text/html' } });
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
async function withFetch(fn, body) {
  const real = global.fetch;
  global.fetch = fn;
  try { return await body(); } finally { global.fetch = real; }
}
const PER_POSTING = ['dover', 'polymer', 'trinet', 'join', 'werecruit', 'phenompeople', 'gohire', 'hiringthing'];

test('a posting whose page could not be read is stored and filled later, not dropped', () => {
  for (const ats of [...PER_POSTING, 'deel']) {
    assert.ok(LATER_TEXT_ATS.has(ats), ats);
    assert.equal(typeof getAdapter(ats).fetchDescription, 'function', ats);
  }
});

test('adapters that read a page per posting ask for the stored ids', () => {
  for (const ats of [...PER_POSTING, 'trakstar']) assert.equal(getAdapter(ats).wantsStoredState, true, ats);
});

test('polymer: a stored posting is only marked seen, and gets no request', async () => {
  const asked = [];
  const ids = AXOFT.items.map((x) => `polymer_${x.id}`);
  await withFetch(async (u) => {
    asked.push(String(u));
    return /\/jobs\/\d+$/.test(String(u)) ? json({ description: '<p>Text.</p>' }) : json({ items: AXOFT.items, meta: { is_last: true } });
  }, async () => {
    const r = await getAdapter('polymer').fetchJobs('axoft', { describedIds: new Set(ids.slice(1)) });
    assert.deepEqual(r.jobs.slice(1), ids.slice(1).map((external_id) => ({ external_id, seenOnly: true })));
    assert.equal(r.jobs[0].description, '<p>Text.</p>');
    assert.equal(asked.filter((u) => /\/jobs\/\d+$/.test(u)).length, 1);
  });
});

test('dover: a list shorter than its own count is marked capped', async () => {
  const row = { id: '11111111-1111-4111-8111-111111111111', title: 'Engineer', locations: [] };
  const run = (count) => withFetch(async (u) => {
    if (/careers-page-slug/.test(String(u))) return json({ id: 'x', slug: 'acme', name: 'Acme' });
    return json({ count, next: null, results: [row] });
  }, () => getAdapter('dover').fetchJobs('acme', { describedIds: [`dover_${row.id}`] }));
  assert.equal((await run(1)).meta.capped, false);
  assert.equal((await run(5)).meta.capped, true);
});

test('a crawl the crawler gave up on stops', async () => {
  await withFetch(async () => json({ items: AXOFT.items, meta: { is_last: true } }), async () => {
    await assert.rejects(() => getAdapter('polymer').fetchJobs('axoft', { signal: AbortSignal.abort() }), /crawl aborted \(retry\)/);
  });
});

test('a page that is not a posting is retried, never read as an empty posting (which retires the job)', async () => {
  const urls = {
    hiringthing: 'https://acme.hiringthing.com/job/1/x',
    phenompeople: 'https://careers.acme.com/us/en/job/R1/x',
    werecruit: 'https://careers.werecruit.io/fr/acme/offres/x-abc123',
    gohire: 'https://jobs.gohire.io/acme-abcd1234/x-1/',
  };
  await withFetch(async () => html('<html><title>One moment</title></html>'), async () => {
    for (const [ats, url] of Object.entries(urls)) await assert.rejects(() => getAdapter(ats).fetchDescription(url), /unexpected page \(retry\)/, ats);
  });
});

// Last: it leaves the GoHire adapter waiting.
test('gohire: the 24 hour limit stops every further request', async () => {
  let n = 0;
  await withFetch(async () => { n++; return html('User 192.0.2.1 limit exceeded so please wait for 24 hours.', 429); }, async () => {
    for (let i = 0; i < 3; i++) await assert.rejects(() => getAdapter('gohire').fetchJobs('abcd1234'), /rate limited.*\(retry\)/);
  });
  assert.equal(n, 1);
});
