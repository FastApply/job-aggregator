'use strict';
/** A title search sends many similar titles in `q`; demand is what the user typed. */
const test = require('node:test');
const assert = require('node:assert/strict');
const connection = require('../src/db/connection');
const writes = [];
connection.query = async (_sql, params) => { writes.push(params); return { rows: [] }; };
const { recordSearchDemand } = require('../src/api/searchDemand');

test('a title search records the typed roles under its own key', async () => {
  await recordSearchDemand({ q: 'head of product,VP Product,CPO', match: 'title', typed: 'Head of Product' }, 3);
  await recordSearchDemand({ q: 'head of product', typed: 'ignored' }, 40);
  assert.deepEqual(writes.map((p) => [p[0], p[1]]), [
    ['head of product|||||title', 'head of product'],
    ['head of product||||', 'head of product'],
  ]);
});
