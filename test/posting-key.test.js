const test = require('node:test');
const assert = require('node:assert');
const { backfill, backfillPass, updateSql, countSql, RANGE_END_SQL, OUTBOX_SQL } = require('../scripts/backfill-posting-key');
const dup = require('../scripts/posting-key-duplicates');

// Fake jobs table: sparse ids, each { id, live, key }. Answers the backfill's four queries.
function fakeDb({ ids, removed = [], unkeyable = [], outbox = [0], lockedOnce = [] }) {
  const rows = ids.map((id) => ({ id, live: !removed.includes(id), key: null, keyable: !unkeyable.includes(id) }));
  const locked = new Set(lockedOnce);
  const calls = [];
  let o = 0;
  const q = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql === RANGE_END_SQL) {
      const [lo, max, offset] = params;
      const r = rows.filter((x) => x.id >= lo && x.id <= max).sort((a, b) => a.id - b.id)[offset];
      return { rows: r ? [{ id: String(r.id) }] : [] }; // pg returns bigint as a string
    }
    if (sql === OUTBOX_SQL) return { rows: [{ n: outbox[Math.min(o++, outbox.length - 1)] }] };
    const live = /removed_at IS NULL/.test(sql);
    const inRange = (x) => x.id >= params[0] && x.id <= params[1] && x.key === null && x.live === live;
    if (/^\s*UPDATE jobs j/.test(sql)) {
      let n = 0;
      for (const x of rows.filter(inRange)) {
        if (locked.has(x.id)) { locked.delete(x.id); continue; } // SKIP LOCKED
        if (!x.keyable) continue;
        x.key = `greenhouse:acme:${x.id}`; n++;
      }
      return { rowCount: n };
    }
    if (/^\s*SELECT count\(\*\) FILTER/.test(sql)) {
      const r = rows.filter(inRange);
      return { rows: [{ fillable: r.filter((x) => x.keyable).length, unkeyable: r.filter((x) => !x.keyable).length }] };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return { q, rows, calls };
}

const noSleep = async () => {};

test('ranges hold BATCH rows each over sparse ids, contiguous, ending at maxId', async () => {
  const ids = [1, 2, 5, 90, 91, 400, 1000, 1001, 5000];
  const f = fakeDb({ ids });
  const r = await backfillPass(f.q, { minId: 1, maxId: 5000, batch: 3, dryRun: false, pauseMs: 0, sleep: noSleep });
  const ranges = f.calls.filter((c) => /^\s*UPDATE/.test(c.sql)).map((c) => c.params);
  assert.deepEqual(ranges, [[1, 5], [6, 400], [401, 5000]], 'each range ends at the 3rd id, the last at maxId');
  assert.equal(r.ranges, 3);
  assert.equal(r.filled, 9);
  assert.ok(f.rows.every((x) => x.key));
});

test('MIN_ID/MAX_ID bound the walk', async () => {
  const f = fakeDb({ ids: [1, 2, 3, 4, 5, 6, 7, 8] });
  const r = await backfillPass(f.q, { minId: 3, maxId: 6, batch: 10, dryRun: false, pauseMs: 0, sleep: noSleep });
  assert.equal(r.filled, 4);
  assert.deepEqual(f.rows.filter((x) => x.key).map((x) => x.id), [3, 4, 5, 6]);
});

test('dry run writes nothing, counts fillable and unkeyable rows, and never waits or pauses', async () => {
  const f = fakeDb({ ids: [1, 2, 3, 4, 5], unkeyable: [4], outbox: [10 ** 9] });
  let slept = 0;
  const r = await backfillPass(f.q, { minId: 1, maxId: 5, batch: 2, dryRun: true, pauseMs: 200, sleep: async () => { slept++; } });
  assert.ok(!f.calls.some((c) => /UPDATE/i.test(c.sql)), 'no UPDATE issued');
  assert.ok(f.rows.every((x) => x.key === null));
  assert.equal(r.filled, 4);
  assert.equal(r.unkeyable, 1);
  assert.equal(slept, 0);
  assert.ok(!f.calls.some((c) => c.sql === OUTBOX_SQL), 'a dry run does not poll the outbox');
});

test('waits while the index_dirty_at backlog is at MAX_OUTBOX, and pauses between batches', async () => {
  const f = fakeDb({ ids: [1, 2, 3, 4], outbox: [50000, 40000, 100] });
  const sleeps = [];
  await backfillPass(f.q, { minId: 1, maxId: 4, batch: 2, dryRun: false, pauseMs: 200, maxOutbox: 40000, pollMs: 9999,
    sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, [9999, 9999, 200], 'two outbox waits before batch 1, one pause between the two batches, none after the last');
  const order = f.calls.map((c) => (c.sql === OUTBOX_SQL ? 'outbox' : /UPDATE/.test(c.sql) ? 'update' : 'range'));
  assert.deepEqual(order, ['range', 'outbox', 'outbox', 'outbox', 'update', 'range', 'outbox', 'update']);
});

test('live rows only by default; ALL=1 adds a second pass over removed rows; a rerun fills what was skipped', async () => {
  const f = fakeDb({ ids: [1, 2, 3, 4], removed: [2, 4], lockedOnce: [3] });
  const opts = { minId: 1, maxId: 4, batch: 10, dryRun: false, pauseMs: 0, sleep: noSleep };
  const a = await backfill(f.q, opts);
  assert.equal(a.live.filled, 1, 'row 3 was locked by a crawl and skipped');
  assert.equal(a.removed, null);
  assert.deepEqual(f.rows.filter((x) => x.key).map((x) => x.id), [1]);
  const b = await backfill(f.q, { ...opts, all: true });
  assert.equal(b.live.filled, 1);
  assert.equal(b.removed.filled, 2);
  assert.ok(f.rows.every((x) => x.key));
});

test('the batch UPDATE sets only posting_key, from the board key, on NULL rows in the range, skipping locked rows', () => {
  for (const live of [true, false]) {
    const s = updateSql(live);
    assert.match(s, /SET posting_key = c\.ats \|\| ':' \|\| lower\(c\.ats_slug\) \|\| ':' \|\| j\.external_id\s+FROM companies c/);
    assert.equal((s.match(/\bSET\b/g) || []).length, 1);
    assert.ok(!/,\s*\w+\s*=/.test(s.split('FROM companies')[0]), 'one assignment');
    assert.match(s, /id BETWEEN \$1 AND \$2 AND posting_key IS NULL/);
    assert.match(s, /FOR UPDATE SKIP LOCKED/);
    assert.match(s, /c\.id = j\.company_id AND c\.ats <> '' AND c\.ats_slug <> '' AND j\.external_id <> ''/);
    assert.match(s, live ? /removed_at IS NULL/ : /removed_at IS NOT NULL/);
    assert.match(countSql(live), live ? /j\.removed_at IS NULL/ : /j\.removed_at IS NOT NULL/);
    assert.ok(!/UPDATE|DELETE/i.test(countSql(live)));
  }
});

test('the duplicates report is read-only and groups live keyed rows held more than once', async () => {
  for (const s of [dup.DUP_GROUPS, dup.SUMMARY_SQL, dup.TOP_SQL, dup.UNKEYED_SQL]) {
    assert.ok(!/\b(UPDATE|DELETE|INSERT|ALTER|DROP)\b/i.test(s), 'read-only');
  }
  assert.match(dup.DUP_GROUPS, /WHERE removed_at IS NULL AND posting_key IS NOT NULL/);
  assert.match(dup.DUP_GROUPS, /GROUP BY posting_key\s+HAVING count\(\*\) > 1/);
  assert.match(dup.DUP_GROUPS, /array_agg\(DISTINCT company_id ORDER BY company_id\) AS company_ids/);
  assert.match(dup.TOP_SQL, /ORDER BY n DESC, posting_key\s+LIMIT \$1/);
  assert.match(dup.SUMMARY_SQL, /sum\(n - 1\)/);
  const seen = [];
  const q = async (sql, params) => {
    seen.push([sql, params]);
    if (sql === dup.SUMMARY_SQL) return { rows: [{ keys: 2, rows: '5', surplus: '3', companies: 4 }] };
    if (sql === dup.TOP_SQL) return { rows: [{ posting_key: 'lever:acme:1', n: 3, company_ids: [7, 9, 11] }] };
    if (sql === dup.UNKEYED_SQL) return { rows: [{ n: '12' }] };
    throw new Error(sql);
  };
  const r = await dup.report(q, { top: 20 });
  assert.deepEqual(seen.find(([s]) => s === dup.TOP_SQL)[1], [20]);
  assert.deepEqual({ ...r, top: undefined }, { keys: 2, rows: 5, surplus: 3, companies: 4, unkeyedLive: 12, top: undefined });
  assert.deepEqual(r.top[0].company_ids, [7, 9, 11]);
});
