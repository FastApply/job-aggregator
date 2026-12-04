const test = require('node:test');
const assert = require('node:assert');
const platsbanken = require('../src/ingest/sources/platsbanken');
const nav = require('../src/ingest/sources/nav');
const tyomarkkinatori = require('../src/ingest/sources/tyomarkkinatori');
const { classifyError } = require('../src/ingest/runner');

// A fake fetch: route(url, init) -> { status?, json?, text? } | throws. Records every call.
function fakeFetch(route) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const r = await route(String(url), init);
    const status = r.status || 200;
    const body = r.text !== undefined ? r.text : JSON.stringify(r.json);
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null },
      json: async () => JSON.parse(body), text: async () => body };
  };
  fn.calls = calls;
  return fn;
}
const noSleep = async () => {};
async function collect(gen) { const out = []; for await (const x of gen) out.push(x); return out; }

// ---------------------------------------------------------------- Platsbanken
// Fixture shaped like jobsearch.api.jobtechdev.se/search hits (the fields the mapper and
// discover-boards-from-urls.js read): application_details.url, employer.name / organization_number.
const pbHit = (id, url, name, org) => ({ id, headline: 'x', application_details: { url }, employer: { name, organization_number: org } });

test('platsbanken: hits become postings with the org number and Teamtailor host as hints', async () => {
  const f = fakeFetch((url) => {
    if (url === 'https://karriar.acme.se/') return { text: '<html><script src="https://teamtailor-cdn.com/x.js"></script>' };
    if (url === 'https://jobs.other.se/') return { text: '<html>own site</html>' };
    const u = new URL(url);
    if (u.searchParams.get('region') !== '01' || u.searchParams.get('offset') !== '0') return { json: { total: { value: 0 }, hits: [] } };
    return { json: { total: { value: 4 }, hits: [
      pbHit('1', 'https://recruit.visma.com/External/Assignment?guidAssignment=abc', 'Kommunen', '212000-1234'),
      pbHit('2', 'https://karriar.acme.se/jobs/77-dev', 'Acme AB', '5560001111'),
      pbHit('3', 'https://jobs.other.se/apply/1', 'Other AB', '5560002222'),
      { id: '4', application_details: { url: null }, employer: { name: 'Email only' } },
      pbHit('1', 'https://recruit.visma.com/External/Assignment?guidAssignment=abc', 'Kommunen', '212000-1234'), // boundary repeat
    ] } };
  });
  const saved = [];
  const out = await collect(platsbanken.postings({ fetch: f, sleep: noSleep, saveCursor: async (c, o) => saved.push([c && JSON.parse(JSON.stringify(c)), o]) }));
  assert.deepEqual(out.map((p) => p.id), ['1', '2', '3', '4'], 'one posting per ad');
  assert.deepEqual(out[0], { id: '1', url: 'https://recruit.visma.com/External/Assignment?guidAssignment=abc', company: 'Kommunen', hint: { org: '212000-1234', teamtailorHost: null } });
  assert.equal(out[1].hint.teamtailorHost, 'karriar.acme.se');
  assert.equal(out[2].hint.teamtailorHost, null, 'a careers host that is not Teamtailor');
  assert.equal(out[3].url, null);
  assert.equal(f.calls.filter((c) => c.url.startsWith('https://jobsearch.')).length, 21, 'one page per county');
  assert.deepEqual(saved[saved.length - 1], [null, { done: true }], 'a finished walk clears the cursor');
  assert.equal(saved.length, 22, 'a checkpoint after each county');
});

test('platsbanken: a county over the 1,900 cap is split by publication date', () => {
  const halves = platsbanken.splitShard('01|2020-01-01T00:00:00|2031-01-01T00:00:00');
  assert.equal(halves.length, 2);
  assert.match(halves[0], /^01\|2020-01-01T00:00:00\|2025-07-02T/);
  assert.equal(halves[0].split('|')[2], halves[1].split('|')[1]);
  assert.equal(platsbanken.splitShard('01|2026-12-04T10:00:00|2026-12-04T11:00:00'), null, 'an hour is not split');
  const u = new URL(platsbanken.pageUrl('01|2020-01-01T00:00:00|2031-01-01T00:00:00', 200));
  assert.deepEqual([u.searchParams.get('region'), u.searchParams.get('offset'), u.searchParams.get('limit')], ['01', '200', '100']);
});

test('platsbanken: a split walk resumes from its cursor; a stale cursor starts over', async () => {
  const pages = [];
  const f = fakeFetch((url) => {
    const u = new URL(url);
    pages.push(`${u.searchParams.get('region')}@${u.searchParams.get('published-before').slice(0, 4)}:${u.searchParams.get('offset')}`);
    if (u.searchParams.get('region') === '25' && u.searchParams.get('published-before') === '2031-01-01T00:00:00' && u.searchParams.get('published-after') === '2020-01-01T00:00:00') {
      return { json: { total: { value: 5000 }, hits: [] } }; // over the cap: split
    }
    if (u.searchParams.get('region') === '25') return { json: { total: { value: 1 }, hits: [pbHit(`25-${u.searchParams.get('published-after')}`, 'https://x.varbi.com/what:job/1', 'X', null)] } };
    return { json: { total: { value: 0 }, hits: [] } };
  });
  const now = () => new Date('2026-12-04T03:00:00Z').getTime();
  const cursor = { startedAt: '2026-12-04T02:00:00.000Z', queue: ['25|2020-01-01T00:00:00|2031-01-01T00:00:00'], shard: null, offset: 0 };
  const out = await collect(platsbanken.postings({ cursor, fetch: f, sleep: noSleep, now }));
  assert.equal(out.length, 2, 'both halves of the split county');
  assert.equal(pages.length, 3, 'only the county left in the cursor');
  pages.length = 0;
  await collect(platsbanken.postings({ cursor: { ...cursor, startedAt: '2026-12-02T02:00:00.000Z' }, fetch: f, sleep: noSleep, now }));
  assert.ok(pages.length >= 21, 'a cursor from an earlier day is dropped');
});

// ---------------------------------------------------------------- NAV
// Fixture shaped like pam-stilling-feed.nav.no: feed pages of { items: [{ id, _feed_entry: {status} }],
// next_url } and feed entries { ad_content: { applicationUrl, sourceurl, link, employer } }.
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.e30.sig';
function navFeed({ refuseFirst = false, refuseAlways = false } = {}) {
  let tokens = 0; let refused = false;
  return fakeFetch((url, init) => {
    if (url.endsWith('/api/publicToken')) { tokens++; return { text: `Public token: ${TOKEN}\n` }; }
    if (refuseAlways || (refuseFirst && !refused)) { refused = true; return { status: 401, text: 'Unauthorized' }; }
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    const path = url.replace('https://pam-stilling-feed.nav.no', '');
    const pages = {
      '/api/v1/feed': { items: [{ id: 'a', _feed_entry: { status: 'ACTIVE' } }, { id: 'b', _feed_entry: { status: 'ACTIVE' } }], next_url: '/api/v1/feed/p2' },
      '/api/v1/feed/p2': { items: [{ id: 'b', _feed_entry: { status: 'INACTIVE' } }, { id: 'c', _feed_entry: { status: 'ACTIVE' } }, { id: 'd', _feed_entry: { status: 'ACTIVE' } }], next_url: '/api/v1/feed/p3' },
      '/api/v1/feed/p3': { items: [], next_url: null },
    };
    if (pages[path]) return { json: pages[path] };
    const entries = {
      a: { ad_content: { applicationUrl: 'https://acme.recman.page/job/1', employer: { name: 'Acme AS', orgnr: '999' } } },
      c: { ad_content: { sourceurl: 'https://jobs.lever.co/norco/1', employer: { orgnr: '123456789' } } },
      d: {},
    };
    const id = path.split('/').pop();
    return entries[id] ? { json: entries[id] } : { status: 404, text: 'not found' };
  });
}

test('nav: walks the change log, keeps the latest status, yields only ACTIVE ads', async () => {
  const f = navFeed();
  const saved = [];
  const out = await collect(nav.postings({ cursor: null, fetch: f, sleep: noSleep, saveCursor: async (c) => saved.push(c) }));
  assert.deepEqual(out, [
    { id: 'a', url: 'https://acme.recman.page/job/1', company: 'Acme AS' },
    { id: 'c', url: 'https://jobs.lever.co/norco/1', company: '123456789' },
  ], 'b went INACTIVE later in the log; d carries no ad');
  assert.ok(!f.calls.some((c) => c.url.endsWith('/feedentry/b')), 'no entry fetch for an inactive ad');
  assert.deepEqual(saved, [{ next: '/api/v1/feed/p3' }], 'cursor = the last page, saved after the entries');
});

test('nav: a rerun resumes from the cursor and reads only the tail', async () => {
  const f = navFeed();
  const out = await collect(nav.postings({ cursor: { next: '/api/v1/feed/p2' }, fetch: f, sleep: noSleep }));
  assert.ok(!f.calls.some((c) => c.url.endsWith('/api/v1/feed')), 'the start of the log is not re-read');
  assert.deepEqual(out.map((p) => p.id), ['c']);
});

test('nav: a refused public token is fetched again; one that stays refused is a login problem', async () => {
  const f = navFeed({ refuseFirst: true });
  const out = await collect(nav.postings({ fetch: f, sleep: noSleep }));
  assert.equal(out.length, 2);
  assert.equal(f.calls.filter((c) => c.url.endsWith('/api/publicToken')).length, 2);
  let err;
  try { await collect(nav.postings({ fetch: navFeed({ refuseAlways: true }), sleep: noSleep })); } catch (e) { err = e; }
  assert.equal(err.status, 401);
  assert.equal(classifyError(err), 'needs_login');
});

// ---------------------------------------------------------------- Työmarkkinatori
// Fixture shaped like tyomarkkinatori.fi's search: { content: [{ id, applicationUrl: { values },
// employer: { name | ownerName } }], totalPages, totalElements }.
test('tyomarkkinatori: pages until totalPages, picks fi/en/sv link and employer name', async () => {
  const bodies = [];
  const f = fakeFetch((url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const n = body.paging.pageNumber;
    if (n === 0) {
      return { json: { totalElements: 4, totalPages: 2, content: [
        { id: 'f1', applicationUrl: { values: { sv: 'https://x.sv/', fi: 'https://acme.talentadore.com/apply/dev/Ab12' } }, employer: { name: 'Acme Oy' } },
        { id: 'f2', applicationUrl: { values: { en: 'https://jobs.lever.co/finco/1' } }, employer: { ownerName: { sv: 'Fin Ab', fi: 'Fin Oy' } } },
      ] } };
    }
    return { json: { totalElements: 4, totalPages: 2, content: [
      { id: 'f2', applicationUrl: { values: { en: 'https://jobs.lever.co/finco/1' } } }, // repeated across pages
      { id: 'f3', employer: { ownerName: { sv: 'Bara Ab' } } },
    ] } };
  });
  const out = await collect(tyomarkkinatori.postings({ fetch: f, sleep: noSleep }));
  assert.deepEqual(out, [
    { id: 'f1', url: 'https://acme.talentadore.com/apply/dev/Ab12', company: 'Acme Oy' },
    { id: 'f2', url: 'https://jobs.lever.co/finco/1', company: 'Fin Oy' },
    { id: 'f3', url: null, company: 'Bara Ab' },
  ]);
  assert.deepEqual(bodies.map((b) => [b.query, b.paging.pageSize, b.paging.pageNumber]), [['', 90, 0], ['', 90, 1]]);
});

test('tyomarkkinatori: a 400 past the last page ends the walk; an empty walk is an error; 429 is surfaced', async () => {
  const f = fakeFetch((url, init) => (JSON.parse(init.body).paging.pageNumber === 0
    ? { json: { totalElements: 999, totalPages: 200, content: [{ id: 'a', applicationUrl: { values: { fi: 'https://a.varbi.com/' } } }] } }
    : { status: 400, text: 'page too deep' }));
  assert.equal((await collect(tyomarkkinatori.postings({ fetch: f, sleep: noSleep }))).length, 1);
  await assert.rejects(collect(tyomarkkinatori.postings({ fetch: fakeFetch(() => ({ status: 404, text: '' })), sleep: noSleep })), /no ads fetched/);
  let err;
  try { await collect(tyomarkkinatori.postings({ fetch: fakeFetch(() => ({ status: 429, text: 'slow down' })), sleep: noSleep })); } catch (e) { err = e; }
  assert.equal(err.status, 429);
  assert.equal(classifyError(err), 'rate_limited');
});
