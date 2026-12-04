const test = require('node:test');
const assert = require('node:assert');
const { Gate, classify, keyOf } = require('../src/ingest/gate');

// A fake production: a companies table and an INSERT that records what it was asked to add.
function fakeProd(boards) {
  const inserted = [];
  const q = async (sql, params) => {
    if (/SELECT id, ats, lower\(ats_slug\)/.test(sql)) {
      const after = params[0];
      return { rows: boards.filter((b) => b.id > after).slice(0, 50000) };
    }
    if (/INSERT INTO companies/.test(sql)) {
      const [names, ats, slugs, urls, domains, origin] = params;
      const rows = ats.map((a, i) => ({ ats: a, ats_slug: slugs[i] }));
      inserted.push(...ats.map((a, i) => ({ name: names[i], ats: a, slug: slugs[i], url: urls[i], domain: domains[i], origin })));
      return { rows };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  };
  return { q, inserted };
}

const PROD = [
  { id: 1, ats: 'greenhouse', slug: 'stripe' },
  { id: 2, ats: 'lever', slug: 'binance' },
  { id: 3, ats: 'ashby', slug: 'deadco' }, // a failed board still counts as "have"
];

test('a board production already has is skipped, whatever case the link uses', () => {
  const have = (a, s) => new Set(PROD.map((b) => keyOf(b.ats, b.slug))).has(keyOf(a, s));
  assert.equal(classify({ url: 'https://boards.greenhouse.io/Stripe/jobs/123' }, have).action, 'skip');
  assert.equal(classify({ url: 'https://jobs.lever.co/binance/abc-123' }, have).action, 'skip');
  assert.equal(classify({ url: 'https://jobs.ashbyhq.com/deadco/xyz' }, have).action, 'skip');
});

test('a new board on a platform we crawl is added', () => {
  const r = classify({ url: 'https://boards.greenhouse.io/newco/jobs/1' }, () => false);
  assert.equal(r.action, 'add');
  assert.equal(r.board.ats, 'greenhouse');
  assert.equal(r.board.slug, 'newco');
});

test('anything we do not crawl is left alone', () => {
  const none = () => false;
  assert.equal(classify({ url: 'https://simplify.jobs/p/123' }, none).action, 'leave', 'no board in the link');
  assert.equal(classify({ url: 'https://www.acme.com/careers/job/42' }, none).action, 'leave', 'own career site, no board');
  assert.equal(classify({ url: null }, none).action, 'leave');
  // A parseable board on a platform not in SUPPORTED_ATS.
  const r = classify({ board: { ats: 'notaplatform', slug: 'x', careerUrl: 'https://x' } }, none);
  assert.equal(r.action, 'leave');
  assert.match(r.reason, /platform not crawled/);
});

test('Workable marketplace links are left to the worker\'s marketplace walk', () => {
  const r = classify({ url: 'https://jobs.workable.com/view/3FpCkHZE7bZRTvtyfit3So/engineer-in-mumbai-at-deepsource', company: 'DeepSource' }, () => false);
  assert.equal(r.action, 'leave');
  assert.match(r.reason, /marketplace/);
  // An apply.workable.com account is a real board.
  assert.equal(classify({ url: 'https://apply.workable.com/acme/j/ABC123/' }, () => false).action, 'add');
});

test('a board resolved by the source itself (Simplify) is used instead of the link', () => {
  const r = classify({ url: 'https://simplify.jobs/p/123', board: { ats: 'lever', slug: 'newco', careerUrl: 'https://jobs.lever.co/newco' } }, () => false);
  assert.equal(r.action, 'add');
});

test('the gate loads production in pages, adds each new board once, and remembers it', async () => {
  const prod = fakeProd(PROD);
  const g = new Gate(prod.q, { source: 'aiapply' });
  await g.refresh();
  assert.equal(g.keys.size, 3);
  for (const url of ['https://boards.greenhouse.io/stripe/jobs/1', 'https://boards.greenhouse.io/newco/jobs/1',
    'https://boards.greenhouse.io/newco/jobs/2', 'https://simplify.jobs/p/9']) await g.see({ url, company: 'NewCo' });
  assert.deepEqual(g.stats, { skip: 2, add: 1, leave: 1, added: 0 }, 'second newco posting is a skip: already queued');
  assert.equal(await g.flush(), 1);
  assert.equal(prod.inserted.length, 1);
  assert.deepEqual(prod.inserted[0], { name: 'NewCo', ats: 'greenhouse', slug: 'newco', url: 'https://boards.greenhouse.io/newco', domain: 'boards.greenhouse.io', origin: 'ingest:aiapply' });
  assert.equal((await g.see({ url: 'https://boards.greenhouse.io/newco/jobs/3' })).action, 'skip', 'known after flush');
  assert.equal(await g.flush(), 0, 'nothing pending');
});

test('dry run classifies and counts but writes nothing', async () => {
  const prod = fakeProd(PROD);
  const g = new Gate(prod.q, { source: 'replay' });
  await g.see({ url: 'https://jobs.lever.co/brandnew/1' });
  assert.equal(await g.flush({ dryRun: true }), 0);
  assert.equal(prod.inserted.length, 0);
});

test('the insert only adds boards production still lacks, and never resurrects a dead one', async () => {
  const prod = fakeProd([]);
  const g = new Gate(prod.q, { source: 'x' });
  await g.see({ url: 'https://jobs.lever.co/brandnew/1' });
  let sql = '';
  const spy = async (s, p) => { if (/INSERT/.test(s)) sql = s; return prod.q(s, p); };
  g.q = spy;
  await g.flush();
  assert.match(sql, /WHERE NOT EXISTS \(SELECT 1 FROM companies c WHERE c\.ats = v\.ats AND lower\(c\.ats_slug\) = lower\(v\.slug\)\)/);
  assert.match(sql, /ON CONFLICT \(career_url\) DO NOTHING/);
});

// ---------------------------------------------------------------- revive
// A production with statuses, recording the revive UPDATE as well as inserts.
function fakeProdWithStatus(boards) {
  const prod = fakeProd(boards);
  const revived = [];
  const q = async (sql, params) => {
    if (/UPDATE companies SET status = 'active'/.test(sql)) {
      const ids = params[0].filter((id) => boards.find((b) => b.id === id && b.status === 'failed'));
      for (const id of ids) boards.find((b) => b.id === id).status = 'active';
      revived.push({ sql, ids: params[0] });
      return { rows: ids.map((id) => ({ id })) };
    }
    return prod.q(sql, params);
  };
  return { q, inserted: prod.inserted, revived };
}

const PROD_STATUS = [
  { id: 1, ats: 'greenhouse', slug: 'stripe', status: 'active' },
  { id: 2, ats: 'ashby', slug: 'deadco', status: 'failed' },
  { id: 3, ats: 'lever', slug: 'dupe', status: 'inactive' },
  { id: 4, ats: 'lever', slug: 'nocrawl', status: 'unsupported' },
  { id: 5, ats: 'recruitee', slug: 'twice', status: 'failed' },
  { id: 6, ats: 'recruitee', slug: 'Twice', status: 'active' }, // same board, one row active
  { id: 7, ats: 'teamtailor', slug: 'gone', status: 'failed' },
  { id: 8, ats: 'teamtailor', slug: 'gone', status: 'failed' },
];

test('revive: a failed board that posts again is set back to active, once, in a batch', async () => {
  const prod = fakeProdWithStatus(PROD_STATUS.map((b) => ({ ...b })));
  const g = new Gate(prod.q, { source: 'platsbanken' });
  const r1 = await g.see({ url: 'https://jobs.ashbyhq.com/deadco/1' });
  assert.equal(r1.action, 'revive');
  assert.equal((await g.see({ url: 'https://jobs.ashbyhq.com/deadco/2' })).action, 'skip', 'second ad: already queued');
  assert.equal((await g.see({ url: 'https://gone.teamtailor.com/jobs/9' })).action, 'revive');
  assert.equal(g.queued, 2);
  assert.equal(await g.flush(), 0, 'flush returns boards created; revives are counted apart');
  assert.equal(prod.revived.length, 1, 'one UPDATE for the batch');
  assert.deepEqual(prod.revived[0].ids.sort(), [2, 7, 8], 'every failed row of the board');
  assert.match(prod.revived[0].sql, /SET status = 'active', error_message = NULL, updated_at = now\(\)/);
  assert.match(prod.revived[0].sql, /WHERE id = ANY\(\$1::bigint\[\]\) AND status = 'failed'/);
  assert.equal(g.stats.revive, 2);
  assert.equal(g.stats.revived, 3);
  assert.equal(prod.inserted.length, 0, 'a revived board is never inserted again');
  assert.equal((await g.see({ url: 'https://jobs.ashbyhq.com/deadco/3' })).action, 'skip', 'active after the flush');
  assert.equal(g.queued, 0);
});

test('revive: inactive, unsupported and boards with an active row are skipped, not revived', async () => {
  const prod = fakeProdWithStatus(PROD_STATUS.map((b) => ({ ...b })));
  const g = new Gate(prod.q, { source: 'x' });
  assert.equal((await g.see({ url: 'https://jobs.lever.co/dupe/1' })).action, 'skip', 'inactive duplicate');
  assert.equal((await g.see({ url: 'https://jobs.lever.co/nocrawl/1' })).action, 'skip', 'unsupported');
  assert.equal((await g.see({ url: 'https://jobs.lever.co/stripe-not/1' })).action, 'add');
  assert.equal((await g.see({ board: { ats: 'recruitee', slug: 'twice', careerUrl: 'https://twice.recruitee.com' } })).action, 'skip',
    'one of its rows is active: crawled already');
  await g.flush();
  assert.equal(prod.revived.length, 0);
});

test('revive: a dry run counts the revive but writes nothing', async () => {
  const prod = fakeProdWithStatus(PROD_STATUS.map((b) => ({ ...b })));
  const g = new Gate(prod.q, { source: 'x' });
  assert.equal((await g.see({ url: 'https://jobs.ashbyhq.com/deadco/1' })).action, 'revive');
  assert.equal(await g.flush({ dryRun: true }), 0);
  assert.equal(prod.revived.length, 0);
  assert.equal(g.stats.revive, 1);
  assert.equal(g.stats.revived || 0, 0);
  assert.equal((await g.see({ url: 'https://jobs.ashbyhq.com/deadco/2' })).action, 'skip', 'each board counted once per run');
});

test('revive: classify reports revive only when haveBoard says so', () => {
  const r = classify({ url: 'https://jobs.ashbyhq.com/deadco/1' }, () => 'revive');
  assert.equal(r.action, 'revive');
  assert.equal(r.board.slug, 'deadco');
  assert.equal(classify({ url: 'https://jobs.ashbyhq.com/deadco/1' }, () => true).action, 'skip');
});

test('revive: a refresh while a revive is queued keeps it queued once', async () => {
  const prod = fakeProdWithStatus(PROD_STATUS.map((b) => ({ ...b })));
  const g = new Gate(prod.q, { source: 'x' });
  await g.see({ url: 'https://jobs.ashbyhq.com/deadco/1' });
  await g.refresh(true);
  assert.equal((await g.see({ url: 'https://jobs.ashbyhq.com/deadco/2' })).action, 'skip');
  await g.flush();
  assert.deepEqual(prod.revived[0].ids, [2]);
});

test('a hint reaches boardFromUrl: a Teamtailor custom careers domain is a board', () => {
  const r = classify({ url: 'https://karriar.acme.se/jobs/123-x', company: 'Acme', hint: { teamtailorHost: 'karriar.acme.se' } }, () => false);
  assert.equal(r.action, 'add');
  assert.deepEqual([r.board.ats, r.board.slug], ['teamtailor', 'karriar.acme.se']);
  assert.equal(classify({ url: 'https://karriar.acme.se/jobs/123-x', company: 'Acme' }, () => false).action, 'leave');
});
