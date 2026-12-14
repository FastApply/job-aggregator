'use strict';
// Nearest-neighbour search for the vocabulary build (src/enrich/nearest.js): worker threads and
// the in-thread fallback give the plain loop's answers, ties keep the earlier vector.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pack, nearestMany } = require('../src/enrich/nearest');

const D = 21; // not a multiple of 4: exercises the tail of the unrolled loop
let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
const unitVec = () => { const v = Array.from({ length: D }, rand); const n = Math.hypot(...v); return Float32Array.from(v, (x) => x / n); };

function brute(queries, against) {
  return queries.map((q) => {
    let best = -1, at = -1;
    against.forEach((v, j) => { let s = 0; for (let i = 0; i < D; i++) s += q[i] * v[i]; if (s > best) { best = s; at = j; } });
    return { at, sim: best };
  });
}

test('worker threads and the in-thread fallback match a plain loop', async () => {
  const against = Array.from({ length: 700 }, unitVec);
  const queries = Array.from({ length: 300 }, unitVec);
  const want = brute(queries, against);
  for (const threads of [0, 1, 3]) {
    const r = await nearestMany(pack(queries, D), pack(against, D), { dims: D, count: queries.length, rows: against.length, threads });
    assert.deepEqual([...r.at], want.map((w) => w.at), `threads=${threads}`);
    r.sim.forEach((s, i) => assert.ok(Math.abs(s - want[i].sim) < 1e-5));
  }
});

test('ties keep the earlier vector; nothing to compare against gives -1', async () => {
  const v = unitVec();
  const r = await nearestMany(pack([v], D), pack([v, v, v], D), { dims: D, count: 1, rows: 3, threads: 0 });
  assert.equal(r.at[0], 0);
  const none = await nearestMany(pack([v], D), pack([], D), { dims: D, count: 1, rows: 0, threads: 2 });
  assert.deepEqual([none.at[0], none.sim[0]], [-1, -1]);
  const empty = await nearestMany(pack([], D), pack([v], D), { dims: D, count: 0, rows: 1 });
  assert.equal(empty.at.length, 1, 'no queries: an unused placeholder');
});
