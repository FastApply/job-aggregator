'use strict';
/**
 * Feed twins (src/utils/feed-twins.js): a feed's row for a posting the ATS crawl also holds is
 * never served. The cases are the two First Apply applications that went to the wrong job
 * through one (pref-match loop, 2026-10-28) and the guards that keep unrelated rows apart.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { atsPostingKey, isAtsRow, findFeedTwins } = require('../src/utils/feed-twins');

// The rows as the live board held them (ids and URLs real, descriptions dropped).
const APPLOVIN_ATS = { id: 766180088, ats: 'greenhouse', external_id: 'greenhouse_4723320006', url: 'https://boards.greenhouse.io/applovin/jobs/4723320006?gh_jid=4723320006', location: 'Palo Alto, CA' };
const APPLOVIN_FEED = { id: 927294059, ats: 'greenhouse', external_id: '185dfc341bf5b2076745a365bad6fb6307215fcde89cc3128e1c7f245dfa0d86', url: 'https://job-boards.greenhouse.io/applovin/jobs/4723320006', location: 'Palo Alto, CA, Toronto' };
const PROPERTYSE_ATS = { id: 525008742, ats: 'workable', external_id: 'workable_6756FD5D61', url: 'https://apply.workable.com/propertyse/j/6756FD5D61/', employment_type: 'contract' };
const PROPERTYSE_FEED = { id: 480193819, ats: 'workable', external_id: '10b7e08fb674c0dd5c7c440b330504a0cd982c43710ad822312ba3afe403460c', url: 'https://apply.workable.com/propertyse/j/6756FD5D61/', employment_type: null };

/** A query stub over a fixed set of live rows, recording what it was asked. */
function fakeDb(liveRows) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM jobs\s+WHERE external_id = ANY/.test(sql)) {
      return { rows: liveRows.filter((r) => params[0].includes(r.external_id)) };
    }
    return { rows: [], rowCount: 0 };
  };
  return { query, calls };
}

test('the URL names the posting the ATS crawl keys on, whatever host form the feed used', () => {
  assert.deepEqual(atsPostingKey('greenhouse', APPLOVIN_FEED.url), { externalId: 'greenhouse_4723320006', board: 'applovin' });
  assert.deepEqual(atsPostingKey('greenhouse', APPLOVIN_ATS.url), { externalId: 'greenhouse_4723320006', board: 'applovin' });
  assert.deepEqual(atsPostingKey('workable', PROPERTYSE_FEED.url), { externalId: 'workable_6756FD5D61', board: 'propertyse' });
  assert.deepEqual(atsPostingKey('lever', 'https://jobs.lever.co/acme/0b4c7e1a-1111-2222-3333-444455556666/apply'),
    { externalId: 'lever_0b4c7e1a-1111-2222-3333-444455556666', board: 'acme' });
  assert.deepEqual(atsPostingKey('bamboohr', 'https://acme.bamboohr.com/careers/77'), { externalId: 'bamboohr_77', board: 'acme' });
});

test('URLs that do not carry the posting id are never keyed', () => {
  assert.equal(atsPostingKey('workable', 'https://jobs.workable.com/view/ohVMqWoHVJdhjPZbbKPxWZ/remote-marketing'), null);
  assert.equal(atsPostingKey('greenhouse', 'https://careers.example.com/open-roles'), null);
  assert.equal(atsPostingKey('workday', 'https://x.wd1.myworkdayjobs.com/en-US/ext/job/R1'), null, 'no requisition suffix');
  assert.equal(atsPostingKey('workday', 'https://x.wd1.myworkdayjobs.com/en-US/ext'), null, 'a site, not a posting');
  assert.equal(atsPostingKey('workday', 'https://wd3.myworkdaysite.com/en-US/job/Title_R1'), null, 'pod host without a tenant');
  assert.equal(atsPostingKey('icims', 'https://careers-x.icims.com/jobs/12/title/job'), null, 'unrecognised ATS');
  assert.equal(atsPostingKey('greenhouse', 'not a url'), null);
});

test('a row the ATS crawl wrote is told apart from a feed row', () => {
  assert.equal(isAtsRow(APPLOVIN_ATS), true);
  assert.equal(isAtsRow(PROPERTYSE_ATS), true);
  assert.equal(isAtsRow(APPLOVIN_FEED), false);
  assert.equal(isAtsRow(PROPERTYSE_FEED), false);
});

test('both real feed twins are found against their live ATS rows, in one lookup', async () => {
  const db = fakeDb([APPLOVIN_ATS, PROPERTYSE_ATS]);
  const twins = await findFeedTwins([APPLOVIN_FEED, PROPERTYSE_FEED, APPLOVIN_ATS, PROPERTYSE_ATS], db.query);
  assert.deepEqual([...twins.entries()].sort(), [[480193819, 525008742], [927294059, 766180088]]);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(db.calls[0].params[0].sort(), ['greenhouse_4723320006', 'workable_6756FD5D61']);
});

test('no live ATS row, no twin: a feed row is the only copy and stays', async () => {
  const db = fakeDb([]);
  assert.equal((await findFeedTwins([APPLOVIN_FEED], db.query)).size, 0);
});

test('a per-board id on ANOTHER board is not a twin', async () => {
  const other = { id: 1, ats: 'bamboohr', external_id: 'bamboohr_77', url: 'https://othercorp.bamboohr.com/careers/77' };
  const feed = { id: 2, ats: 'bamboohr', external_id: 'feedhash', url: 'https://acme.bamboohr.com/careers/77' };
  assert.equal((await findFeedTwins([feed], fakeDb([other]).query)).size, 0);
});

test('nothing recognisable costs no query', async () => {
  const db = fakeDb([]);
  await findFeedTwins([APPLOVIN_ATS, { id: 3, ats: 'workday', external_id: 'x', url: 'https://x.wd1.myworkdayjobs.com/a' }], db.query);
  assert.equal(db.calls.length, 0);
});

test('the Meili sync deletes a dirty feed twin from the index instead of indexing it', async () => {
  const added = [], deleted = [];
  const db = fakeDb([APPLOVIN_ATS]);
  const dirty = [{ ...APPLOVIN_FEED, removed_at: null, dirty_txt: '2026-10-28 21:00:00' }, { ...APPLOVIN_ATS, removed_at: null, dirty_txt: '2026-10-28 21:00:01' }];
  const query = async (sql, params) => {
    if (/WHERE j\.index_dirty_at IS NOT NULL/.test(sql)) return { rows: dirty };
    if (/UPDATE jobs SET index_dirty_at = NULL/.test(sql)) return { rowCount: params[0].length };
    if (/FROM companies/.test(sql)) return { rows: [] };
    return db.query(sql, params);
  };
  const conn = path.resolve(__dirname, '../src/db/connection.js');
  const meili = path.resolve(__dirname, '../src/utils/meili.js');
  const sync = path.resolve(__dirname, '../src/tasks/meili-sync.js');
  const saved = [conn, meili, sync].map((k) => require.cache[k]);
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: { query } };
  require.cache[meili] = { id: meili, filename: meili, loaded: true, exports: {
    enabled: true, health: async () => ({ ok: true }), toDocument: (r) => ({ id: r.id }),
    addDocuments: async (docs) => added.push(...docs.map((d) => d.id)), deleteDocuments: async (ids) => deleted.push(...ids) } };
  delete require.cache[sync];
  try {
    const { syncMeili } = require(sync);
    const out = await syncMeili();
    assert.deepEqual(added, [766180088], 'the ATS row is indexed');
    assert.deepEqual(deleted, [927294059], 'the twin leaves the index');
    assert.equal(out.feedTwins, 1);
  } finally {
    [conn, meili, sync].forEach((k, i) => { if (saved[i]) require.cache[k] = saved[i]; else delete require.cache[k]; });
  }
});

test('the demand crawler does not store a twin of a live ATS row', async () => {
  const sqls = [];
  const db = fakeDb([APPLOVIN_ATS]);
  const query = async (sql, params) => { sqls.push(sql); return db.query(sql, params); };
  const conn = path.resolve(__dirname, '../src/db/connection.js');
  const crawl = path.resolve(__dirname, '../src/tasks/demand-crawl.js');
  const saved = [conn, crawl].map((k) => require.cache[k]);
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: { query, closeDb: async () => {} } };
  delete require.cache[crawl];
  try {
    const { upsertNormalized } = require(crawl);
    const added = await upsertNormalized({
      externalId: 'lmcv-123', source: 'liftmycv', atsHint: 'greenhouse', company: 'AppLovin',
      applyUrl: 'https://job-boards.greenhouse.io/applovin', jobUrl: APPLOVIN_FEED.url,
      title: 'Business Operations Analyst', location: 'Palo Alto, CA, Toronto',
    });
    assert.equal(added, 0);
    assert.equal(db.calls.length, 1, 'the twin lookup ran (the job was not dropped for another reason)');
    assert.equal(sqls.filter((s) => /INSERT INTO (jobs|companies)/.test(s)).length, 0, 'nothing written');
  } finally {
    [conn, crawl].forEach((k, i) => { if (saved[i]) require.cache[k] = saved[i]; else delete require.cache[k]; });
  }
});

// Housecall Pro's posting on its own careers page (pref-match loop, 2026-11-30): the feed row
// #232924217, dated 2026-07-16, was served beside the Greenhouse row #337725973 (2022-06-03).
const HOUSECALL_ATS = { id: 337725973, ats: 'greenhouse', external_id: 'greenhouse_4540960004', url: 'https://www.housecallpro.com/careers/open-positions/?gh_jid=4540960004' };
const HOUSECALL_FEED = { id: 232924217, ats: 'greenhouse', external_id: '2261641610', url: 'https://www.housecallpro.com/careers/open-positions/?gh_jid=4540960004' };

test("an employer's own page with gh_jid names the Greenhouse posting", () => {
  assert.deepEqual(atsPostingKey('greenhouse', HOUSECALL_FEED.url), { externalId: 'greenhouse_4540960004', board: 'housecallpro.com' });
  assert.equal(atsPostingKey('greenhouse', 'https://careers.example.com/open-roles?gh_jid=abc'), null);
  assert.equal(atsPostingKey('greenhouse', 'https://careers.example.com/open-roles?gh_src=1'), null);
});

test('the Housecall Pro feed row is a twin of its Greenhouse row', async () => {
  const twins = await findFeedTwins([HOUSECALL_FEED, HOUSECALL_ATS], fakeDb([HOUSECALL_ATS]).query);
  assert.deepEqual([...twins.entries()], [[232924217, 337725973]]);
});

test("a Greenhouse id is one posting on the employer's page and on greenhouse.io", async () => {
  const ats = { id: 10, ats: 'greenhouse', external_id: 'greenhouse_7564911', url: 'https://job-boards.greenhouse.io/avepoint/jobs/7564911' };
  const feed = { id: 11, ats: 'greenhouse', external_id: 'feedhash', url: 'https://www.avepoint.com/careers/job-detail?gh_jid=7564911' };
  assert.deepEqual([...(await findFeedTwins([feed], fakeDb([ats]).query)).entries()], [[11, 10]]);
});

// Transak's Breezy posting under an old title slug (pref-match loop, 2026-12-01): the feed row
// #546606710 had an empty location and remote_worldwide beside the Breezy row #274870768 (Bangalore).
const TRANSAK_ATS = { id: 274870768, ats: 'breezy', external_id: 'breezy_750b99be3a2101', url: 'https://transak-inc.breezy.hr/p/750b99be3a2101-software-engineer-backend-multiple-levels-sde-1-em' };
const TRANSAK_FEED = { id: 546606710, ats: 'breezy', external_id: 'e644e5b1839ce9b5a2387f09e28bba49fdb623ed669a7592b57edc32941809ff', url: 'https://transak-inc.breezy.hr/p/750b99be3a2101-software-development-engineer-backend' };

test('a Breezy URL names its posting by the id before the title slug', () => {
  assert.deepEqual(atsPostingKey('breezy', TRANSAK_FEED.url), { externalId: 'breezy_750b99be3a2101', board: 'transak-inc' });
  assert.deepEqual(atsPostingKey('breezy', 'https://acme.breezy.hr/p/fc138db16f5e/apply'), { externalId: 'breezy_fc138db16f5e', board: 'acme' });
  assert.equal(atsPostingKey('breezy', 'https://acme.breezy.hr/'), null);
  assert.equal(atsPostingKey('breezy', 'https://acme.example.com/p/fc138db16f5e-sales'), null);
});

test("the Transak feed row is a twin of its Breezy row, and another board's id is not", async () => {
  const twins = await findFeedTwins([TRANSAK_FEED, TRANSAK_ATS], fakeDb([TRANSAK_ATS]).query);
  assert.deepEqual([...twins.entries()], [[546606710, 274870768]]);
  const other = { ...TRANSAK_FEED, id: 12, url: 'https://someone-else.breezy.hr/p/750b99be3a2101-software-development-engineer-backend' };
  assert.equal((await findFeedTwins([other], fakeDb([TRANSAK_ATS]).query)).size, 0);
});

// J&J requisition R-110204 as the live board held it on 2026-12-07: the crawler's row and a
// liftmycv row on the same board, one with the location segment and one with the locale.
const JJ_ATS = { id: 1377072197, ats: 'workday', external_id: 'workday_R-110204',
  url: 'https://jj.wd5.myworkdayjobs.com/JJ/job/Dublin-Ireland/Spine-Sales-Specialist---Johnson---Johnson-MedTech---Orthopedics---Dublin_R-110204' };
const JJ_FEED = { id: 1398529573, ats: 'workday', external_id: 'liftmycv_7b2c691eddc0c5987172b0b67d2a78da261f0e2e40211aab488f03cf2cf7e376',
  url: 'https://jj.wd5.myworkdayjobs.com/en-US/JJ/job/Spine-Sales-Specialist---Johnson---Johnson-MedTech---Orthopedics---Dublin_R-110204' };

test('workday: the tenant and the requisition at the end of the job path, in every host form', () => {
  const want = { externalId: 'workday_R-110204', board: 'jj', full: 'r-110204' };
  assert.deepEqual(atsPostingKey('workday', JJ_ATS.url), want);
  assert.deepEqual(atsPostingKey('workday', JJ_FEED.url), want);
  assert.deepEqual(atsPostingKey('workday', 'https://JJ.myworkdayjobs.com/External/job/Title_R-110204/?source=x'), want, 'no pod, query');
  assert.deepEqual(atsPostingKey('workday', 'https://wd3.myworkdaysite.com/recruiting/bluescope/Careers/job/Port-Kembla/Engineer_JR12345'),
    { externalId: 'workday_JR12345', board: 'bluescope', full: 'jr12345' });
  assert.deepEqual(atsPostingKey('workday', 'https://acme.wd1.myworkdayjobs.com/en-US/ext/details/Driver_JR-0042'),
    { externalId: 'workday_JR-0042', board: 'acme', full: 'jr-0042' });
  assert.deepEqual(atsPostingKey('workday', 'https://rexnord.wd1.myworkdayjobs.com/careers/job/Langley/Engineering-Manager_R26_01659-2'),
    { externalId: 'workday_01659-2', board: 'rexnord', full: 'r26_01659-2' }, 'id as the adapter keys it, full requisition kept');
});

test('workday: a feed row is a twin of the crawler row on the same tenant, never of another tenant', async () => {
  const OTHER = { ...JJ_ATS, id: 5, url: JJ_ATS.url.replace('jj.wd5', 'kenvue.wd5') };
  const db = fakeDb([JJ_ATS]);
  assert.deepEqual([...(await findFeedTwins([JJ_FEED, JJ_ATS], db.query)).entries()], [[1398529573, 1377072197]]);
  const other = fakeDb([OTHER]);
  assert.equal((await findFeedTwins([JJ_FEED], other.query)).size, 0);
});

test('workday: the same tail of a different requisition is not a twin', async () => {
  // Crawler row keyed workday_1207303 (its list bullet); its link is posting 1207303-2.
  const ATS = { id: 1, ats: 'workday', external_id: 'workday_1207303',
    url: 'https://acme.wd1.myworkdayjobs.com/External/job/Austin/FPGA-Development-Engineer_1207303-2' };
  const FEED = { id: 2, ats: 'workday', external_id: 'aiapply_9',
    url: 'https://acme.wd1.myworkdayjobs.com/en-US/External/job/ASIC-Front-end-verification-engineer_1207303' };
  assert.equal((await findFeedTwins([FEED], fakeDb([ATS]).query)).size, 0);
  const R25 = { id: 3, ats: 'workday', external_id: 'workday_00719',
    url: 'https://rexnord.wd1.myworkdayjobs.com/careers/job/Pasig/Customer-Care-Advocate_R25_00719' };
  const R26 = { id: 4, ats: 'workday', external_id: 'sprout_1',
    url: 'https://rexnord.wd1.myworkdayjobs.com/en-US/careers/job/Customer-Care-Advocate_R26_00719' };
  assert.equal((await findFeedTwins([R26], fakeDb([R25]).query)).size, 0);
  const SAME = { ...R26, id: 5, url: R25.url.replace('/careers/job/Pasig/', '/en-US/careers/job/') };
  assert.equal((await findFeedTwins([SAME], fakeDb([R25]).query)).size, 1);
});

test('the retire pass: finds twins in chunks, waits on the outbox, retires with the ATS row id', async () => {
  const { retireFeedTwins } = require('../src/tasks/retire-feed-twins');
  const calls = [];
  let outbox = [45000, 100];
  const q = async (sql, params) => {
    calls.push(sql);
    if (/external_id NOT LIKE/.test(sql)) return { rows: [JJ_FEED, PROPERTYSE_FEED] };
    if (/WHERE external_id = ANY/.test(sql)) return { rows: [JJ_ATS, PROPERTYSE_ATS].filter((r) => params[0].includes(r.external_id)) };
    if (/index_dirty_at IS NOT NULL/.test(sql)) return { rows: [{ n: outbox.shift() }] };
    if (/^\s*UPDATE jobs/.test(sql)) {
      assert.deepEqual(params[1].sort(), ['feed twin of #1377072197', 'feed twin of #525008742']);
      return { rowCount: params[0].length };
    }
    return { rows: [] };
  };
  const dry = await retireFeedTwins(q, { dry: true });
  assert.deepEqual([dry.twins, dry.retired], [2, 0]);
  const t = await retireFeedTwins(q, { sleep: async () => {} });
  assert.deepEqual([t.twins, t.retired, t.perAts], [2, 2, { workday: 1, workable: 1 }]);
  assert.equal(calls.filter((s) => /index_dirty_at IS NOT NULL/.test(s)).length, 2, 'waited once above the limit');
});
