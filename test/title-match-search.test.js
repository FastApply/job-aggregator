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
  assert.equal(calls.multiSearch.length, 1, 'nothing found must not be retried loosely');
  assert.equal(calls.search.length, 0);
  assert.equal(calls.multiSearch[0][0].matchingStrategy, 'all');
  assert.deepEqual(calls.multiSearch[0][0].attributesToSearchOn, ['title']);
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
  assert.equal(calls.multiSearch[0][0].q, 'head product');
  await jobsSearch.search({ q: '"head of product"', match: 'title', limit: 20 });
  assert.equal(calls.multiSearch[1][0].q, '"head of product"');
});

test('overlapping roles report only the pages that exist', async () => {
  const same = Array.from({ length: 30 }, (_, i) => hit(String(i), 'Product Director'));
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
  const same = Array.from({ length: 150 }, (_, i) => hit(String(i), 'Product Director'));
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
  assert.equal(calls.multiSearch[0].length, 1);
  assert.equal(calls.multiSearch[0][0].q, '"Head, Product"');
});

test('the index answer is checked word by word: no lookalikes, plural titles kept', async () => {
  const titles = ['Head of Product', 'Head of Production', 'Head of Digital Products', 'Head, Product',
    'Head of Produce', 'Head of Logistics', 'Développeur Full Stack', 'Retail Lead'];
  stubIndex(() => titles.map((t, i) => hit(String(i), t)));
  const found = async (filters) => (await jobsSearch.search({ match: 'title', limit: 20, ...filters })).rows.map((r) => r.title);
  assert.deepEqual(await found({ q: 'head of product' }), ['Head of Product', 'Head of Digital Products', 'Head, Product']);
  assert.deepEqual(await found({ q: '"head, product"' }), ['Head, Product']);
  assert.deepEqual(await found({ q: 'developpeur' }), ['Développeur Full Stack']);
  assert.deepEqual(await found({ must: 'AI' }), []);
  assert.equal((await jobsSearch.search({ q: 'head of product', match: 'title', limit: 20 })).total, 3);
});

test('a long request is cut to the limits, and each query to ten words', async () => {
  const calls = stubIndex();
  const long = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ');
  const q = [long, ...Array.from({ length: 40 }, (_, i) => `role${i}`)].join(',');
  await jobsSearch.search({ q, must: 'a1,b2,c3,d4,e5', match: 'title', limit: 20 });
  assert.equal(calls.multiSearch[0].length, 24);
  assert.equal(calls.multiSearch[0][0].q.split(' ').length, 10);
  assert.ok(calls.multiSearch[0][0].q.startsWith('a1 b2 c3 w0 '), 'the fourth must entry is not read');
});

test('plurals typed, joined spellings, other alphabets, quotes and symbols', async () => {
  const cases = [
    ['software engineers', 'Software Engineer', true],
    ['head of products', 'Head of Product', true],
    ['developers', 'Senior Developer', true],
    ['coach', 'Head Coaches', true],
    ['front end developer', 'Frontend Developer', true],
    ['full-stack developer', 'Fullstack Developer', true],
    ['e-commerce manager', 'Ecommerce Manager', true],
    ['glowny ksiegowy', 'Główny Księgowy', true],
    ['مدير انتاج', 'مدير إنتاج', true],
    ['ит', 'Кредитный специалист', false],
    ['senior "product manager"', 'Senior Manager, Product Marketing', false],
    ['senior "product manager"', 'Senior Product Manager', true],
    ['sales + marketing', 'Sales and Marketing Manager', true],
    ['a&r manager', 'A&R Manager', true],
    ['a&r manager', 'R Manager', false],
    ['intern', 'International Sales Manager', false],
    ['frontend developer', 'Front-End Developer', true],
    ['fullstack developer', 'Full Stack Developer', true],
    ['facility manager', 'Facilities Manager', true],
    ['facilities manager', 'Facility Manager', true],
    ['developers advocate', 'Developer Advocate', true],
    ['"developers advocate"', 'Developer Advocate', true],
  ];
  for (const [q, title, expected] of cases) {
    stubIndex(() => [hit('1', title)]);
    const res = await jobsSearch.search({ q, match: 'title', limit: 20 });
    assert.equal(res.rows.length, expected ? 1 : 0, `${q} vs ${title}`);
  }
});

test('a must entry of two words stays together', async () => {
  stubIndex(() => ['Machine Learning Engineer', 'Learning Machine Operator'].map((t, i) => hit(String(i), t)));
  const res = await jobsSearch.search({ must: 'machine learning', match: 'title', limit: 20 });
  assert.deepEqual(res.rows.map((r) => r.title), ['Machine Learning Engineer']);
});

test('one broad title serves a fixed read: same total and order on every page', async () => {
  const all = Array.from({ length: 3000 }, (_, i) => hit(String(i), 'Software Engineer'));
  const calls = stubIndex(() => all);
  const page = (offset) => jobsSearch.search({ q: 'software engineer', match: 'title', limit: 20, offset });
  assert.equal((await page(0)).total, 1000);
  assert.equal((await page(980)).rows.length, 20);
  assert.equal(calls.multiSearch.length, 2, 'one read per request');
});

test('a q with no word in it finds nothing', async () => {
  const calls = stubIndex(() => [hit('1', 'Anything')]);
  for (const filters of [{ q: '&' }, { q: '-' }, { q: '""' }, { must: '&' }, { q: '', must: '-,+' }]) {
    const res = await jobsSearch.search({ ...filters, match: 'title', limit: 20 });
    assert.equal(res.total, 0, JSON.stringify(filters));
  }
  assert.equal(calls.multiSearch.length + calls.search.length, 0);
});

test('every page the total promises is full, with lookalikes and two titles, none repeated', async () => {
  const many = (title, n, from) => Array.from({ length: n }, (_, i) => hit(`${from + i}`, title));
  stubIndex((q) => (q === 'product lead'
    ? [...many('Product Lead', 3, 0), ...many('Product Leader', 600, 100), ...many('Product Lead', 200, 1000)]
    : [...many('Head of Product', 100, 2000), ...many('Head of Production', 900, 3000)]));
  const seen = [];
  const first = await jobsSearch.search({ q: 'head of product,product lead', match: 'title', limit: 50 });
  for (let offset = 0; offset < first.total; offset += 50) {
    const res = await jobsSearch.search({ q: 'head of product,product lead', match: 'title', limit: 50, offset });
    assert.equal(res.total, first.total);
    seen.push(...res.rows.map((r) => r.id));
  }
  assert.equal(seen.length, first.total);
  assert.equal(new Set(seen).size, seen.length);
});

test('a must of two words also matches them written as one', async () => {
  stubIndex(() => [hit('1', 'Fullstack Developer')]);
  const res = await jobsSearch.search({ must: 'full-stack', match: 'title', limit: 20 });
  assert.equal(res.rows.length, 1);
});

test('a must phrase takes the plural on each of its words', async () => {
  stubIndex(() => [hit('1', 'Developer Advocate')]);
  const res = await jobsSearch.search({ must: 'developers advocate', match: 'title', limit: 20 });
  assert.equal(res.rows.length, 1);
});

test('a title read asks the index for row fields only', async () => {
  const calls = stubIndex();
  await jobsSearch.search({ q: 'head of product', match: 'title', limit: 20 });
  const fields = calls.multiSearch[0][0].attributesToRetrieve;
  assert.ok(['id', 'title', 'url', 'company_name'].every((f) => fields.includes(f)));
  assert.ok(!fields.includes('location_tokens') && !fields.includes('description'));
  await jobsSearch.search({ q: 'head of product', limit: 20 });
  assert.equal(calls.search[0].attributesToRetrieve, undefined);
});

test('two neighbouring words also match written as one', async () => {
  stubIndex(() => [hit('1', 'Headproduct')]);
  const res = await jobsSearch.search({ q: 'head product', match: 'title', limit: 20 });
  assert.equal(res.rows.length, 1);
});
