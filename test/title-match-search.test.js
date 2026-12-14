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

test('must words ride on every role, unquoted so a plural still counts', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: 'Head of Product,CPO', match: 'title', must: 'product,"b2b"', limit: 20 });
  assert.deepEqual(calls.multiSearch[0].map((c) => c.q), ['product b2b Head Product', 'product b2b CPO']);
});

test('joining words are not required, so "Head, Product" is reachable', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: 'head of product', match: 'title', limit: 20 });
  assert.equal(calls.search[0].q, 'head product');
  await jobsSearch.search({ q: '"head of product"', match: 'title', limit: 20 });
  assert.equal(calls.search[1].q, '"head of product"');
});

test('overlapping roles report only the pages that exist', async () => {
  const same = Array.from({ length: 30 }, (_, i) => hit(String(i), 'Director of Product'));
  stubIndex(() => same);
  const res = await jobsSearch.search({ q: 'Director Product,Product Director', match: 'title', limit: 20 });
  assert.equal(res.total, 30);
});

test('past the hit budget every row served is inside the total', async () => {
  stubIndex((q) => Array.from({ length: 500 }, (_, i) => hit(`${q}-${i}`, q)));
  const roles = Array.from({ length: 24 }, (_, i) => `role${i}`).join(',');
  const res = await jobsSearch.search({ q: roles, match: 'title', limit: 200 });
  assert.equal(res.rows.length, 200);
  assert.equal(res.total, 24 * Math.floor(4000 / 24));
});

test('without match=title a search of more than 24 roles still sends them all in its one query', async () => {
  const calls = stubIndex();
  meili.multiSearch = async () => { throw new Error('404'); };
  const roles = Array.from({ length: 30 }, (_, i) => `role${i}`);
  await jobsSearch.search({ q: roles.join(','), limit: 20 });
  assert.equal(calls.search[0].q, roles.join(' '));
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

test('heavily overlapping roles never report a page that is not there', async () => {
  const same = Array.from({ length: 150 }, (_, i) => hit(String(i), 'Director of Product'));
  stubIndex(() => same);
  const q = 'Director Product,Product Director';
  for (const offset of [0, 140, 160]) {
    const res = await jobsSearch.search({ q, match: 'title', limit: 20, offset });
    assert.equal(res.total, 150, `offset ${offset}`);
    assert.equal(res.rows.length, Math.max(0, Math.min(20, 150 - offset)), `offset ${offset}`);
  }
});

test('a comma or curly quotes inside a phrase do not split it', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: '“Head, Product”', match: ['title', 'title'], limit: 20 });
  assert.equal(calls.search[0].q, '"Head, Product"');
  assert.equal(calls.search[0].matchingStrategy, 'all');
});
