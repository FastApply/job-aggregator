'use strict';
/**
 * Every crawl records what really happened (migration 0007, scripts/crawl-companies-local.js).
 * On 2026-12-04 5,373 active Workday boards had been "synced" within two days and returned
 * nothing: a throttled crawl recorded no error, an empty one cleared it, and last_synced_at only
 * meant "claimed". Throttled and timed-out boards now back off instead of re-dueing every 10 min.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.DATABASE_URL; // nothing here may reach a real database
const crawler = require('../scripts/crawl-companies-local');
const { classifyCrawlError, outcomeUpdate, errorUpdate, backoffMinutes, crawlCompany } = crawler;

test('crawl errors are classed', () => {
  const cases = {
    'Workday HTTP 429': 'throttled',
    'Breezy HTTP 503': 'throttled',
    'Workday throttled (HTTP 429 after 3 attempts) https://acme.wd1.myworkdayjobs.com/wday/cxs': 'throttled',
    'Workday: discovery throttled for acme, retry later': 'throttled',
    'Workday: all 2 sites failed for acme — A: Workday throttled (HTTP 503 after 3 attempts) x; B: Workday HTTP 404': 'throttled',
    'The operation was aborted due to timeout': 'timeout',
    'fetch timeout workday': 'timeout',
    'connect ETIMEDOUT 1.2.3.4:443': 'timeout',
    'request timed out': 'timeout',
    'Workday crawl aborted (crawler timeout)': 'timeout',
    'Workday: could not discover config for acme': 'discovery_miss',
    'Workday: could not discover config for acme (miss 2/5)': 'discovery_miss',
    'Greenhouse HTTP 404': 'board_miss',
    'Lever HTTP 400': 'board_miss',
    'board not found': 'board_miss',
    'X HTTP 410 (missing since 2026-10-19T12:00:00.000Z, miss 2)': 'board_miss',
    'Lever HTTP 500': 'http_500',
    'Workable HTTP 403': 'http_403',
    'socket hang up': 'other',
    '': 'other',
  };
  for (const [msg, cls] of Object.entries(cases)) assert.equal(classifyCrawlError(msg), cls, msg);
  assert.equal(classifyCrawlError(undefined), 'other');
});

test('ok and partial: ok_at, job count and a reset streak', () => {
  for (const kind of ['ok', 'partial']) {
    const u = outcomeUpdate(7, kind, 42);
    assert.equal(u.sql, 'UPDATE companies SET last_crawl_at = NOW(), last_crawl_outcome = ?, last_crawl_ok_at = NOW(), last_crawl_jobs = ?, crawl_fail_streak = 0, empty_since = NULL WHERE id = ?');
    assert.deepEqual(u.params, [kind, 42, 7]);
  }
});

test('empty: jobs 0, no ok_at, streak and error_message untouched', () => {
  const u = outcomeUpdate(7, 'empty');
  assert.equal(u.sql, 'UPDATE companies SET last_crawl_at = NOW(), last_crawl_outcome = ?, last_crawl_jobs = 0, empty_since = COALESCE(empty_since, NOW()) WHERE id = ?');
  assert.deepEqual(u.params, ['empty', 7]);
});

test('error: streak + 1, no ok_at, extra SET fragments keep their params in order', () => {
  const u = outcomeUpdate(7, 'error:throttled', null, { sql: 'error_message = ?, x = ?', params: ['boom', 3] });
  assert.equal(u.sql, 'UPDATE companies SET last_crawl_at = NOW(), last_crawl_outcome = ?, crawl_fail_streak = crawl_fail_streak + 1, error_message = ?, x = ? WHERE id = ?');
  assert.deepEqual(u.params, ['error:throttled', 'boom', 3, 7]);
  assert.throws(() => outcomeUpdate(7, 'great'), /unknown crawl outcome/);
});

test('backoff: 30m, 1h, 2h, 4h, 6h, then 6h', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map((s) => backoffMinutes(s)), [30, 60, 120, 240, 360, 360, 360]);
});

const co = (over = {}) => ({ id: 9, ats: 'workday', ats_slug: 'acme', career_url: null, error_message: null, crawl_fail_streak: 0, ...over });
const err = (message) => new Error(message);

test('a throttled crawl records its error and is next due after the backoff', () => {
  const u = errorUpdate(co({ crawl_fail_streak: 2 }), err('Workday throttled (HTTP 429 after 3 attempts) x'), { direct: true, staleMin: 60 });
  assert.equal(u.cls, 'throttled');
  assert.equal(u.streak, 3);
  assert.equal(u.retire, false);
  assert.match(u.sql, /crawl_fail_streak = crawl_fail_streak \+ 1, error_message = \?, last_synced_at = NOW\(\) \+ \(\?::int \* INTERVAL '1 minute'\) WHERE id = \?$/);
  // streak 3 -> 120 min; claimBatch takes rows older than STALE_MIN (60), so last_synced_at = now + 60.
  assert.deepEqual(u.params, ['error:throttled', 'Workday throttled (HTTP 429 after 3 attempts) x', 60, 9]);
});

test('a first timeout is due again in 30 minutes, even under a 60-minute STALE_MIN', () => {
  const u = errorUpdate(co(), err('fetch timeout workday'), { direct: true, staleMin: 60 });
  assert.equal(u.cls, 'timeout');
  assert.deepEqual(u.params.slice(-2), [-30, 9]);
});

test('a transient error does not overwrite a miss counter on the row', () => {
  const prev = 'Workday: could not discover config for acme (miss 3/5)';
  const u = errorUpdate(co({ error_message: prev }), err('fetch timeout workday'), { direct: true, staleMin: 60 });
  assert.equal(u.params[1], prev);
});

test('other transient errors are written and re-due in ~10 min, as before', () => {
  const u = errorUpdate(co(), err('socket hang up'), { direct: true, staleMin: 60 });
  assert.equal(u.cls, 'other');
  assert.match(u.sql, /error_message = \?, last_synced_at = NOW\(\) - INTERVAL '50 minutes' WHERE id = \?$/);
  assert.deepEqual(u.params, ['error:other', 'socket hang up', 9]);
});

test('retire rules are unchanged: board miss held, then retired; never behind a proxy', () => {
  const held = errorUpdate(co(), err('Workday HTTP 404'), { direct: true, staleMin: 60 });
  assert.equal(held.cls, 'board_miss');
  assert.equal(held.retire, false);
  assert.match(held.params[1], /^Workday HTTP 404 \(missing since .*, miss 1\)$/);
  assert.match(held.sql, /last_synced_at = NOW\(\) \+ INTERVAL '300 minutes'/);

  const old = 'Workday HTTP 404 (missing since 2020-01-01T00:00:00.000Z, miss 5)';
  const gone = errorUpdate(co({ error_message: old }), err('Workday HTTP 404'), { direct: true });
  assert.equal(gone.retire, true);
  assert.match(gone.sql, /status = 'failed', error_message = \?, updated_at = NOW\(\)/);

  const proxied = errorUpdate(co({ error_message: old }), err('Workday HTTP 404'), { direct: false, staleMin: 60 });
  assert.equal(proxied.retire, false);
  assert.doesNotMatch(proxied.sql, /status = 'failed'/);
});

test('discovery misses still count up and retire on the last one', () => {
  const first = errorUpdate(co(), err('Workday: could not discover config for acme'), { direct: true, staleMin: 60 });
  assert.equal(first.cls, 'discovery_miss');
  assert.equal(first.retire, false);
  assert.match(first.params[1], /\(miss 1\/5\)$/);
  const last = errorUpdate(co({ error_message: 'Workday: could not discover config for acme (miss 4/5)' }),
    err('Workday: could not discover config for acme'), { direct: true });
  assert.equal(last.retire, true);
  assert.match(last.sql, /status = 'failed'/);
});

// Rule B's clock (migration 0008). Run against a tiny in-memory model of the one column, so the
// transitions are checked by what the SQL does, not only by its text.
function applyEmptySince(sql, before, now) {
  const m = /empty_since = (NULL|COALESCE\(empty_since, NOW\(\)\))/.exec(sql);
  if (!m) return before; // untouched
  return m[1] === 'NULL' ? null : (before === null ? now : before);
}

test('empty_since: set by the first empty crawl, kept by later ones, cleared by jobs, untouched by errors', () => {
  const t0 = '2026-12-01T00:00:00Z';
  const t1 = '2026-12-02T00:00:00Z';
  let v = null;
  v = applyEmptySince(outcomeUpdate(7, 'empty').sql, v, t0);
  assert.equal(v, t0, 'first empty starts the clock');
  v = applyEmptySince(outcomeUpdate(7, 'empty').sql, v, t1);
  assert.equal(v, t0, 'a later empty keeps the original start');
  for (const e of ['error:throttled', 'error:timeout', 'error:board_miss', 'error:other']) {
    const u = outcomeUpdate(7, e, null, { sql: 'error_message = ?', params: ['x'] });
    assert.doesNotMatch(u.sql, /empty_since/, `${e} leaves empty_since alone`);
    v = applyEmptySince(u.sql, v, t1);
    assert.equal(v, t0);
  }
  // errorUpdate (the real error path) does not touch it either, retiring or not.
  for (const msg of ['Workday HTTP 429', 'socket hang up', 'Workday HTTP 404']) {
    assert.doesNotMatch(errorUpdate(co(), err(msg), { direct: true, staleMin: 60 }).sql, /empty_since/, msg);
  }
  for (const kind of ['ok', 'partial']) {
    assert.equal(applyEmptySince(outcomeUpdate(7, kind, 3).sql, t0, t1), null, `${kind} clears the clock`);
    assert.equal(applyEmptySince(outcomeUpdate(7, kind, 3).sql, null, t1), null, `${kind} on a clear clock keeps it clear`);
  }
});

// crawlCompany with a fake adapter, query and jobsRepo.
function harness({ result, timeoutMs }) {
  const calls = [];
  let seenSignal = null;
  const adapter = {
    fetchJobs: (slug, opts) => { seenSignal = opts.signal; return result === 'hang' ? new Promise(() => {}) : Promise.resolve(result); },
  };
  if (timeoutMs) adapter.fetchTimeoutMs = timeoutMs;
  const deps = {
    query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; },
    getAdapter: () => adapter,
    jobsRepo: { syncForCompany: async (id, ats, jobs, opts) => { calls.push({ sync: true, n: jobs.length, partial: opts.partial }); return { added: jobs.length }; } },
  };
  return { calls, deps, signal: () => seenSignal };
}

test('an empty set records "empty" and does not clear error_message', async () => {
  const h = harness({ result: { jobs: [], meta: {} } });
  const prev = 'Workday HTTP 404 (missing since 2026-12-01T00:00:00.000Z, miss 1)';
  const r = await crawlCompany(co({ error_message: prev }), h.deps);
  assert.equal(r.outcome, 'empty');
  assert.equal(h.calls.length, 1, 'one UPDATE for the crawl');
  assert.match(h.calls[0].sql, /last_crawl_outcome = \?, last_crawl_jobs = 0, empty_since = COALESCE\(empty_since, NOW\(\)\) WHERE id = \?$/);
  assert.deepEqual(h.calls[0].params, ['empty', 9]);
  assert.ok(!h.calls.some((c) => /error_message/.test(c.sql || '')), 'error_message left alone');
});

test('jobs returned: one outcome UPDATE that also clears a stale error', async () => {
  const jobs = [{ external_id: 'a', title: 'Engineer' }, { external_id: 'b', title: 'Nurse' }];
  let h = harness({ result: { jobs, meta: {} } });
  let r = await crawlCompany(co({ error_message: 'Workday HTTP 500' }), h.deps);
  assert.equal(r.outcome, 'ok');
  const updates = h.calls.filter((c) => c.sql);
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /last_crawl_ok_at = NOW\(\), last_crawl_jobs = \?, crawl_fail_streak = 0, empty_since = NULL, error_message = NULL WHERE id = \?$/);
  assert.deepEqual(updates[0].params, ['ok', 2, 9]);

  h = harness({ result: { jobs, meta: { capped: true } } });
  r = await crawlCompany(co(), h.deps);
  assert.equal(r.outcome, 'partial');
  assert.equal(h.calls.find((c) => c.sync).partial, true);
  const u = h.calls.find((c) => c.sql);
  assert.deepEqual(u.params, ['partial', 2, 9]);
  assert.doesNotMatch(u.sql, /error_message/, 'no error to clear');
});

test('the crawler timeout aborts the adapter\'s signal', async () => {
  const h = harness({ result: 'hang', timeoutMs: 20 });
  await assert.rejects(crawlCompany(co(), h.deps), /fetch timeout workday/);
  assert.equal(h.signal().aborted, true);
  assert.equal(classifyCrawlError('fetch timeout workday'), 'timeout');
});

test('a board-logo adapter fills a blank logo; a set logo and other adapters are left alone', async () => {
  const LOGO = 'https://cdn.join.com/62751fb060d6350008ab0544/two-jobs-logo-m.jpg';
  const run = async (adapterExtra, row, logoUrl = LOGO) => {
    const calls = [];
    let seen = null;
    const adapter = { fetchJobs: async (slug, opts) => { seen = opts; return { jobs: [{ external_id: 'x' }], meta: { logoUrl } }; }, ...adapterExtra };
    await crawlCompany(co(row), {
      query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; },
      getAdapter: () => adapter,
      jobsRepo: { syncForCompany: async () => ({ added: 1 }) },
    });
    return { writes: calls.filter((c) => /SET logo_url/.test(c.sql)), opts: seen };
  };
  let r = await run({ boardLogo: true }, { logo_url: null });
  assert.equal(r.writes.length, 1);
  assert.deepEqual(r.writes[0].params, [LOGO, 9, '']);
  assert.equal(r.opts.needsLogo, true);
  r = await run({ boardLogo: true }, { logo_url: 'https://kept.example/logo.png' });
  assert.equal(r.writes.length, 0);
  assert.equal(r.opts.needsLogo, false);
  r = await run({}, { logo_url: null });
  assert.equal(r.writes.length, 0);
  assert.equal(r.opts.needsLogo, undefined);
  r = await run({ boardLogo: true }, { logo_url: null }, 'http://insecure.example/logo.png');
  assert.equal(r.writes.length, 0);
});

test('a signed logo link close to expiry is due for a fresh one; one that would expire soon is never stored', async () => {
  const { logoExpiresSoon } = crawler;
  const now = Date.parse('2026-12-12T10:00:00Z');
  const sas = (se) => `https://storage.hirehive.com/user/Company_1/l.png?sv=2024-05-04&se=${encodeURIComponent(se)}&sig=x`;
  assert.equal(logoExpiresSoon(sas('2027-03-12T09:37:40Z'), now), false);
  assert.equal(logoExpiresSoon(sas('2026-12-20T00:00:00Z'), now), true);
  // TriNet's S3 links last an hour.
  assert.equal(logoExpiresSoon('https://prod-hire.s3-us-west-1.amazonaws.com/l.png?X-Amz-Expires=3600&X-Amz-Date=20261212T091421Z&X-Amz-Signature=x', now), true);
  assert.equal(logoExpiresSoon('https://cdn.join.com/62751fb060d6350008ab0544/two-jobs-logo-m.jpg', now), false);

  const calls = [];
  const fresh = sas('2099-01-01T00:00:00Z');
  const run = async (row, logoUrl) => {
    calls.length = 0;
    let seen = null;
    const adapter = { boardLogo: true, fetchJobs: async (slug, opts) => { seen = opts; return { jobs: [{ external_id: 'x' }], meta: { logoUrl } }; } };
    await crawlCompany(co(row), {
      query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; },
      getAdapter: () => adapter,
      jobsRepo: { syncForCompany: async () => ({ added: 1 }) },
    });
    return { writes: calls.filter((c) => /SET logo_url/.test(c.sql)), opts: seen };
  };
  const expired = sas('2020-01-01T00:00:00Z');
  let r = await run({ logo_url: expired }, fresh);
  assert.equal(r.opts.needsLogo, true);
  assert.deepEqual(r.writes[0].params, [fresh, 9, expired]);
  r = await run({ logo_url: null }, sas('2026-12-12T11:00:00Z'));
  assert.equal(r.writes.length, 0);
});
