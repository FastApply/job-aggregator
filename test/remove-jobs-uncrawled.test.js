const test = require('node:test');
const assert = require('node:assert');
const { removeAll, REMOVE_SQL, REASON } = require('../scripts/remove-jobs-on-uncrawled-boards');

// Fake production: boards, a pool of live jobs per board, and an outbox depth the test controls.
function fake({ boards, jobsPerBoard, outbox = [0] }) {
  const live = new Map(boards.map((b) => [b.id, jobsPerBoard[b.id] || 0]));
  const calls = [];
  let o = 0;
  const q = async (sql, params) => {
    calls.push(sql.trim().split('\n')[0].trim());
    if (/FROM companies WHERE status <> 'active'/.test(sql)) return { rows: boards.filter((b) => b.status !== 'active') };
    if (/index_dirty_at IS NOT NULL/.test(sql)) return { rows: [{ n: outbox[Math.min(o++, outbox.length - 1)] }] };
    if (/UPDATE jobs SET removed_at/.test(sql)) {
      const [ids, limit] = params;
      let left = limit; let n = 0;
      for (const id of ids) { const take = Math.min(left, live.get(id) || 0); live.set(id, live.get(id) - take); left -= take; n += take; }
      return { rowCount: n };
    }
    throw new Error(`unexpected: ${sql}`);
  };
  return { q, live, calls };
}

test('removes every live job of non-active boards, in bounded batches, and keeps active boards untouched', async () => {
  const boards = [{ id: 1, status: 'failed' }, { id: 2, status: 'inactive' }, { id: 3, status: 'unsupported' }, { id: 4, status: 'active' }];
  const f = fake({ boards, jobsPerBoard: { 1: 7, 2: 3, 3: 0, 4: 50 } });
  const n = await removeAll(f.q, { batch: 4, chunk: 2, sleep: async () => {} });
  assert.equal(n, 10);
  assert.equal(f.live.get(1), 0);
  assert.equal(f.live.get(2), 0);
  assert.equal(f.live.get(4), 50, 'active board untouched');
});

test('waits while the search outbox is over the limit', async () => {
  const f = fake({ boards: [{ id: 1, status: 'failed' }], jobsPerBoard: { 1: 2 }, outbox: [50000, 45000, 100] });
  let slept = 0;
  await removeAll(f.q, { batch: 10, maxOutbox: 40000, sleep: async () => { slept++; } });
  assert.equal(slept, 2, 'two waits before the outbox dropped under the limit');
  assert.equal(f.live.get(1), 0);
});

test('the removal is a tagged soft delete that never touches direct jobs', () => {
  assert.match(REMOVE_SQL, /SET removed_at = NOW\(\), removed_reason = 'board_not_crawled'/);
  assert.match(REMOVE_SQL, /removed_at IS NULL AND ats <> 'direct'/);
  assert.match(REMOVE_SQL, /LIMIT \$2/);
  assert.ok(!/DELETE/i.test(REMOVE_SQL));
  assert.equal(REASON, 'board_not_crawled');
});

test('SCOPE=direct removes every live direct job in bounded, paced batches, tagged direct_not_crawled', async () => {
  const { removeDirect, REMOVE_DIRECT_SQL, DIRECT_REASON } = require('../scripts/remove-jobs-on-uncrawled-boards');
  assert.equal(DIRECT_REASON, 'direct_not_crawled');
  assert.match(REMOVE_DIRECT_SQL, /removed_reason = 'direct_not_crawled'/);
  assert.match(REMOVE_DIRECT_SQL, /ats = 'direct' AND removed_at IS NULL LIMIT \$1/);
  assert.ok(!/DELETE/i.test(REMOVE_DIRECT_SQL));
  let left = 12; let outboxChecks = 0;
  const q = async (sql, params) => {
    if (/index_dirty_at IS NOT NULL/.test(sql)) { outboxChecks++; return { rows: [{ n: 0 }] }; }
    if (/UPDATE jobs SET removed_at/.test(sql)) { const n = Math.min(left, params[0]); left -= n; return { rowCount: n }; }
    throw new Error(sql);
  };
  const n = await removeDirect(q, { batch: 5, sleep: async () => {} });
  assert.equal(n, 12);
  assert.equal(left, 0);
  assert.equal(outboxChecks, 3, 'the outbox is checked before every batch');
});

test('SCOPE=simplify removes ats=simplify jobs tagged simplify_not_crawled; unknown scopes are refused', async () => {
  const { removeAts, removeAtsSql, ATS_SCOPES } = require('../scripts/remove-jobs-on-uncrawled-boards');
  assert.equal(ATS_SCOPES.simplify, 'simplify_not_crawled');
  const sql = removeAtsSql('simplify');
  assert.match(sql, /removed_reason = 'simplify_not_crawled'/);
  assert.match(sql, /ats = 'simplify' AND removed_at IS NULL LIMIT \$1/);
  assert.ok(!/DELETE/i.test(sql));
  assert.throws(() => removeAtsSql("greenhouse'; --"), /unknown scope/);
  let left = 7; let seen = '';
  const q = async (s, params) => {
    if (/index_dirty_at IS NOT NULL/.test(s)) return { rows: [{ n: 0 }] };
    if (/UPDATE jobs SET removed_at/.test(s)) { seen = s; const n = Math.min(left, params[0]); left -= n; return { rowCount: n }; }
    throw new Error(s);
  };
  assert.equal(await removeAts(q, 'simplify', { batch: 3, sleep: async () => {} }), 7);
  assert.match(seen, /ats = 'simplify'/);
});
