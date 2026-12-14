'use strict';
/**
 * `match=title` (Browse & Apply). Live 2026-12-14: "head of product" in Saudi Arabia found no
 * posting holding every word, so the last words were dropped and the page was "Head of
 * Logistics", "Head of Corporate"; "Lead product manager" in Qatar became every "Lead ...".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const meili = require('../src/utils/meili');
const jobsSearch = require('../src/db/repositories/jobs-search');

/** An index that records what it was asked and answers from `answer(q)`. */
function stubIndex(answer = () => []) {
  const calls = { search: [], multiSearch: [] };
  const reply = (p) => {
    const hits = answer(p.q);
    return { hits: hits.slice(p.offset || 0, (p.offset || 0) + p.limit), estimatedTotalHits: hits.length };
  };
  meili.enabled = true;
  meili.search = async (p) => { calls.search.push(p); return reply(p); };
  meili.multiSearch = async (qs) => { calls.multiSearch.push(qs); return qs.map(reply); };
  return calls;
}

const hit = (id, title) => ({ id, title, url: `https://x.test/${id}` });

test('title mode searches the title only and never drops a word', async () => {
  const calls = stubIndex();
  const res = await jobsSearch.search({ q: 'head of product', match: 'title', limit: 20 });
  assert.equal(calls.search.length, 1, 'nothing found must not be retried loosely');
  assert.equal(calls.search[0].matchingStrategy, 'all');
  assert.deepEqual(calls.search[0].attributesToSearchOn, ['title']);
  assert.equal(res.widened, false);
  assert.deepEqual(res.rows, []);
});

test('title mode never widens several roles either', async () => {
  const calls = stubIndex();
  const res = await jobsSearch.search({ q: 'head of product,Lead product manager', match: 'title', limit: 20 });
  assert.equal(calls.multiSearch.length, 1);
  assert.equal(calls.search.length, 0);
  for (const q of calls.multiSearch[0]) {
    assert.equal(q.matchingStrategy, 'all');
    assert.deepEqual(q.attributesToSearchOn, ['title']);
  }
  assert.equal(res.widened, false);
});

test('past the hit budget title mode caps the depth instead of bagging the words', async () => {
  const calls = stubIndex();
  const roles = Array.from({ length: 24 }, (_, i) => `role ${i}`).join(',');
  await jobsSearch.search({ q: roles, match: 'title', limit: 200, offset: 200 });
  assert.equal(calls.search.length, 0);
  assert.equal(calls.multiSearch[0].length, 24);
  assert.equal(calls.multiSearch[0][0].limit, Math.floor(4000 / 24));
});

test('title mode with no multi-search gives up to the database, not to one word bag', async () => {
  const calls = stubIndex();
  meili.multiSearch = async () => { throw new Error('404'); };
  const res = await jobsSearch.search({ q: 'a b,c d', match: 'title', limit: 20 });
  assert.equal(res, null);
  assert.equal(calls.search.length, 0);
});

test('must words are required, quoted, on every role', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: 'Head of Product,CPO', match: 'title', must: 'product,"b2b"', limit: 20 });
  assert.deepEqual(calls.multiSearch[0].map((c) => c.q), [
    'Head of Product "product" "b2b"',
    'CPO "product" "b2b"',
  ]);
});

test('overlapping similar titles are counted once when the whole answer is in hand', async () => {
  const same = [hit('1', 'Director of Product')];
  stubIndex(() => same);
  const res = await jobsSearch.search({ q: 'Director Product,Product Director', match: 'title', limit: 20 });
  assert.equal(res.total, 1);
});

test('without match=title the search is unchanged: all fields, widened when empty', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: 'head of product', must: 'product', limit: 20 });
  assert.equal(calls.search[0].q, 'head of product');
  assert.equal(calls.search[0].attributesToSearchOn, undefined);
  assert.equal(calls.search.at(-1).matchingStrategy, 'last');
});
