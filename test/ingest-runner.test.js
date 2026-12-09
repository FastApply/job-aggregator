const test = require('node:test');
const assert = require('node:assert');
const { runSource, classifyError } = require('../src/ingest/runner');
const { isDue, slotStart } = require('../src/ingest/schedule');
const { HttpError } = require('../src/ingest/http');

// A fake production: companies, ingest_cursor, ingest_source, board_link_cache, and a log of writes.
function fakeDb({ boards = [], cursor = null, state = null, cache = [] } = {}) {
  const db = {
    boards: boards.map((b) => ({ ...b })),
    cursor, // stored text
    source: state ? { ...state } : null,
    cache: new Map(cache.map((c) => [c.url_key, c])),
    writes: [],
  };
  db.q = async (sql, params = []) => {
    if (/SELECT state, last_ok_at FROM ingest_source/.test(sql)) return { rows: db.source ? [db.source] : [] };
    if (/SELECT cursor FROM ingest_cursor/.test(sql)) return { rows: db.cursor === null ? [] : [{ cursor: db.cursor }] };
    if (/SELECT id, ats, lower\(ats_slug\)/.test(sql)) {
      return { rows: db.boards.filter((b) => b.id > params[0]).map((b) => ({ id: b.id, ats: b.ats, slug: b.slug.toLowerCase(), status: b.status })) };
    }
    if (/SELECT url_key, ats, slug, career_url, domain FROM board_link_cache/.test(sql)) {
      return { rows: params[0].filter((k) => db.cache.has(k)).map((k) => db.cache.get(k)) };
    }
    db.writes.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
    if (/INSERT INTO companies/.test(sql)) {
      const [names, ats, slugs] = params;
      ats.forEach((a, i) => db.boards.push({ id: 1000 + db.boards.length, ats: a, slug: slugs[i], name: names[i], status: 'active', origin: params[5] }));
      return { rows: ats.map((a, i) => ({ ats: a, ats_slug: slugs[i] })) };
    }
    if (/UPDATE companies SET status = 'active'/.test(sql)) {
      const hit = db.boards.filter((b) => params[0].includes(b.id) && b.status === 'failed');
      for (const b of hit) b.status = 'active';
      return { rows: hit.map((b) => ({ id: b.id })) };
    }
    if (/INSERT INTO ingest_cursor/.test(sql)) { db.cursor = params[2]; db.cursorDone = params[3]; return { rows: [] }; }
    if (/INSERT INTO ingest_source/.test(sql)) {
      const [source, st, error, added] = params;
      const prev = db.source || { boards_added_total: 0, last_ok_at: null };
      db.source = { source, state: st, last_error: error, boards_added_total: prev.boards_added_total + added,
        last_ok_at: st === 'ok' ? new Date() : prev.last_ok_at };
      return { rows: [] };
    }
    if (/INSERT INTO board_link_cache/.test(sql)) { db.cache.set(params[0], { url_key: params[0], ats: params[1], slug: params[2], career_url: params[3], domain: params[4] }); return { rows: [] }; }
    throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
  };
  return db;
}

const BOARDS = [
  { id: 1, ats: 'greenhouse', slug: 'stripe', status: 'active' },
  { id: 2, ats: 'teamtailor', slug: 'oldco', status: 'failed' },
];

// A source from a fixed list of postings; throws `fail` after `failAfter` postings.
function listSource(items, { fail, failAfter = Infinity, checkpointEvery = 0 } = {}) {
  return {
    name: 'fake', loginHelp: 'Copy a fresh token from DevTools.',
    async *postings({ cursor, saveCursor }) {
      const start = cursor ? cursor.pos : 0;
      for (let i = start; i < items.length; i++) {
        if (i - start >= failAfter) throw fail;
        yield items[i];
        if (checkpointEvery && (i + 1) % checkpointEvery === 0) await saveCursor({ pos: i + 1 });
      }
      await saveCursor(null, { done: true });
    },
  };
}

const ITEMS = [
  { url: 'https://boards.greenhouse.io/stripe/jobs/1', company: 'Stripe' }, // skip
  { url: 'https://jobs.lever.co/newco/1', company: 'NewCo' }, // add
  { url: 'https://oldco.teamtailor.com/jobs/7', company: 'OldCo' }, // revive
  { url: 'https://www.example.com/careers/1', company: 'Own site' }, // leave
];

const run = (db, src, opts = {}) => runSource('fake', { q: db.q, sources: { fake: src }, alert: opts.alert || (async () => {}),
  resolveBoards: opts.resolveBoards || (async () => new Map()), ...opts });

test('runner: classifies, writes boards and revives, records ok state', async () => {
  const db = fakeDb({ boards: BOARDS });
  const r = await run(db, listSource(ITEMS));
  assert.equal(r.state, 'ok');
  assert.deepEqual({ seen: r.seen, skip: r.skip, add: r.add, revive: r.revive, leave: r.leave, added: r.added, revived: r.revived },
    { seen: 4, skip: 1, add: 1, revive: 1, leave: 1, added: 1, revived: 1 });
  assert.ok(db.boards.find((b) => b.slug === 'newco' && b.origin === 'ingest:fake'));
  assert.equal(db.boards.find((b) => b.id === 2).status, 'active');
  assert.equal(db.source.state, 'ok');
  assert.equal(db.source.boards_added_total, 1);
  assert.ok(db.source.last_ok_at);
});

test('runner: error classification', () => {
  assert.equal(classifyError(new HttpError(401, 'https://api.x/jobs', '{"error":"invalid or expired token"}')), 'needs_login');
  assert.equal(classifyError(new HttpError(403, 'https://api.x/jobs', 'Clerk: session not found')), 'needs_login');
  assert.equal(classifyError(new HttpError(403, 'https://api.x/jobs', '<html>Forbidden</html>')), 'error', '403 with no login wording');
  assert.equal(classifyError(new HttpError(429, 'https://api.x/jobs', 'slow down')), 'rate_limited');
  assert.equal(classifyError(new HttpError(500, 'https://api.x/jobs', 'boom')), 'error');
  assert.equal(classifyError(new Error('socket hang up')), 'error');
});

test('runner: an expired login stops the source and alerts once; repeats stay quiet', async () => {
  const db = fakeDb({ boards: BOARDS });
  const alerts = [];
  const alert = async (title, text, level) => alerts.push({ title, text, level });
  const dead = new HttpError(401, 'https://api.x/jobs', 'invalid or expired token');
  let pulled = 0;
  const src = { name: 'fake', loginHelp: 'Copy a fresh token from DevTools.',
    async *postings() { for (const p of ITEMS) { pulled++; yield p; if (pulled === 2) throw dead; } } };
  const r1 = await run(db, src, { alert });
  assert.equal(r1.state, 'needs_login');
  assert.equal(pulled, 2, 'no retries after the dead session');
  assert.equal(r1.added, 1, 'boards found before the failure are kept');
  assert.equal(db.source.state, 'needs_login');
  assert.match(db.source.last_error, /expired token/);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /fake needs a fresh login/);
  assert.match(alerts[0].text, /Copy a fresh token from DevTools/);
  pulled = 0;
  await run(db, src, { alert });
  assert.equal(alerts.length, 1, 'same state again: no second alert');
  // a different bad state is a new transition
  const limited = { name: 'fake', async *postings() { yield ITEMS[0]; throw new HttpError(429, 'https://api.x', ''); } };
  const r3 = await run(db, limited, { alert });
  assert.equal(r3.state, 'rate_limited');
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].title, /rate limited/);
  // recovery: ok, no alert, then a plain error alerts again
  await run(db, listSource(ITEMS), { alert });
  assert.equal(db.source.state, 'ok');
  assert.equal(alerts.length, 2);
  await run(db, { name: 'fake', async *postings() { throw new Error('parse failure'); } }, { alert });
  assert.equal(db.source.state, 'error');
  assert.equal(alerts.length, 3);
  assert.match(alerts[2].text, /parse failure/);
});

test('runner: the cursor is saved after the gate flushes, and a rerun resumes from it', async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ url: `https://jobs.lever.co/co${i}/1`, company: `Co${i}` }));
  const db = fakeDb();
  const flushedAtCheckpoint = [];
  const q0 = db.q;
  db.q = async (sql, params) => {
    if (/INSERT INTO ingest_cursor/.test(sql)) flushedAtCheckpoint.push(db.boards.length);
    return q0(sql, params);
  };
  const fail = new Error('network down');
  const r1 = await run(db, listSource(items, { fail, failAfter: 7, checkpointEvery: 3 }));
  assert.equal(r1.state, 'error');
  assert.deepEqual(flushedAtCheckpoint, [3, 6], 'every posting before a checkpoint is in production before the cursor moves');
  assert.deepEqual(JSON.parse(db.cursor), { pos: 6 });
  assert.equal(db.boards.length, 7, 'the 7th board, found after the last checkpoint, is still flushed');
  const r2 = await run(db, listSource(items, { checkpointEvery: 3 }));
  assert.equal(r2.state, 'ok');
  assert.equal(r2.seen, 4, 'resumed at posting 6');
  assert.equal(r2.skip, 1, 'co6 was flushed before the failure');
  assert.equal(r2.added, 3);
  assert.equal(db.cursor, null, 'a finished walk clears the cursor');
  assert.equal(db.cursorDone, true);
});

test('runner: dry run classifies but writes nothing and alerts nothing', async () => {
  const db = fakeDb({ boards: BOARDS });
  const alerts = [];
  const resolveCalls = [];
  const resolveBoards = async (ads, q, opts) => { resolveCalls.push(opts); return new Map(ads.map((a) => [a.url, null])); };
  const items = [...ITEMS, { url: 'https://acme.recman.page/job/1', company: 'Acme' }];
  const r = await run(db, listSource(items, { checkpointEvery: 2 }), { dryRun: true, resolveBoards, alert: async (...a) => alerts.push(a) });
  assert.equal(r.state, 'ok');
  assert.deepEqual({ skip: r.skip, add: r.add, revive: r.revive, leave: r.leave, added: r.added, revived: r.revived },
    { skip: 1, add: 1, revive: 1, leave: 2, added: 0, revived: 0 });
  assert.deepEqual(db.writes, [], 'no INSERT / UPDATE of any kind');
  assert.equal(db.boards.find((b) => b.id === 2).status, 'failed');
  assert.equal(resolveCalls[0].readOnly, true, 'the link cache is read, not written');
  const failing = { name: 'fake', async *postings() { throw new HttpError(429, 'https://x', ''); } };
  const r2 = await run(db, failing, { dryRun: true, alert: async (...a) => alerts.push(a) });
  assert.equal(r2.state, 'rate_limited');
  assert.deepEqual(db.writes, []);
  assert.equal(alerts.length, 0);
});

test('runner: Nordic job links go through the resolver, others through the link parser', async () => {
  const db = fakeDb({ boards: BOARDS });
  const seenAds = [];
  const resolveBoards = async (ads, q, opts) => {
    seenAds.push(...ads);
    assert.equal(opts.jobylon, true);
    return new Map(ads.map((a) => [a.url, a.url.includes('recman') ? { ats: 'recman', slug: 'acme', careerUrl: 'https://acme.recman.page/jobs', domain: 'acme.recman.page' }
      : a.url.includes('visma') ? { ats: 'visma', slug: a.org, careerUrl: `https://jobsearch.api.jobtechdev.se/search?employer=${a.org}`, domain: 'recruit.visma.com' } : null]));
  };
  const items = [
    { url: 'https://apply.recman.page/job_post.php?id=5', company: 'Acme' },
    { url: 'https://recruit.visma.com/External/Assignment?guidAssignment=abc', company: 'Kommun', hint: { org: '2120001234' } },
    { url: 'https://emp.jobylon.com/jobs/123-dev/', company: 'Gone' }, // resolver found nothing
    { url: 'https://karriar.acme.se/jobs/1', company: 'Acme', hint: { teamtailorHost: 'karriar.acme.se' } },
    { url: 'https://x', board: { ats: 'greenhouse', slug: 'stripe', careerUrl: 'https://boards.greenhouse.io/stripe' } },
  ];
  const r = await run(db, listSource(items), { resolveBoards });
  assert.deepEqual(seenAds.map((a) => a.url), items.slice(0, 3).map((p) => p.url), 'only the Nordic job links are resolved');
  assert.equal(seenAds[1].org, '2120001234');
  assert.deepEqual({ skip: r.skip, add: r.add, leave: r.leave, unresolved: r.unresolved }, { skip: 1, add: 3, leave: 1, unresolved: 1 });
  assert.deepEqual(db.boards.filter((b) => b.id >= 1000).map((b) => `${b.ats}|${b.slug}`).sort(),
    ['recman|acme', 'teamtailor|karriar.acme.se', 'visma|2120001234']);
});

test('runner: a stop request ends the run at the next posting without a state verdict', async () => {
  const db = fakeDb({ boards: BOARDS, state: { state: 'error', last_ok_at: null } });
  let n = 0;
  const r = await run(db, listSource(ITEMS), { shouldStop: () => ++n >= 2 });
  assert.equal(r.state, 'stopped');
  assert.equal(r.seen, 2);
  assert.equal(r.added, 1, 'what was found is flushed');
  assert.equal(db.source.state, 'error', 'state left as it was');
});

test('schedule: one run per daily slot, catch-up after a missed slot, needs_login waits', () => {
  const at = (s) => new Date(`${s}Z`);
  assert.deepEqual(slotStart(at('2026-12-04T05:00:00'), 2), at('2026-12-04T02:00:00'));
  assert.deepEqual(slotStart(at('2026-12-04T01:59:00'), 2), at('2026-12-03T02:00:00'));
  assert.equal(isDue(null, at('2026-12-04T02:05:00'), 2), true, 'never ran');
  assert.equal(isDue({ state: 'ok', last_ok_at: at('2026-12-04T02:40:00') }, at('2026-12-04T09:00:00'), 2), false, 'restart after a run');
  assert.equal(isDue({ state: 'ok', last_ok_at: at('2026-12-03T02:40:00') }, at('2026-12-04T01:00:00'), 2), false, 'before today\'s slot');
  assert.equal(isDue({ state: 'ok', last_ok_at: at('2026-12-03T02:40:00') }, at('2026-12-04T02:00:00'), 2), true, 'slot opened');
  assert.equal(isDue({ state: 'error', last_ok_at: at('2026-12-02T02:40:00') }, at('2026-12-04T15:00:00'), 2), true, 'catch-up');
  assert.equal(isDue({ state: 'needs_login', last_ok_at: null }, at('2026-12-04T03:00:00'), 2), false);
});
