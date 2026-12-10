'use strict';
// int8 values (bigint columns, count(*)) arrive as numbers, not node-pg's default strings, so job
// ids keep their JSON type when jobs.id becomes bigint (docs/design/jobs-id-bigint.md).
const test = require('node:test');
const assert = require('node:assert/strict');

test('parseInt8: numbers when safe, the exact string when not', () => {
  const { parseInt8 } = require('../src/db/connection');
  assert.equal(parseInt8('2147483648'), 2147483648);
  assert.equal(parseInt8('0'), 0);
  assert.equal(parseInt8('-12'), -12);
  assert.equal(parseInt8('9007199254740993'), '9007199254740993', 'past 2^53: kept as text, no lost digits');
});

test('Postgres: bigint and count(*) come back as numbers; job ids bind as bigint[]', { skip: !process.env.TEST_PG_URL }, async () => {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = process.env.TEST_PG_URL;
  const key = require.resolve('../src/db/connection');
  delete require.cache[key];
  const conn = require('../src/db/connection');
  try {
    const { rows: [r] } = await conn.query('SELECT 2147483648::bigint AS big, (SELECT count(*) FROM (VALUES (1), (2)) v) AS n, 9007199254740993::bigint AS huge');
    assert.deepEqual([r.big, r.n, r.huge], [2147483648, 2, '9007199254740993']);
    const { rows } = await conn.query('SELECT x FROM unnest(ARRAY[1, 2147483648]::bigint[]) x WHERE x = ANY($1::bigint[]) ORDER BY x', [[2147483648, 1]]);
    assert.deepEqual(rows.map((x) => x.x), [1, 2147483648]);
  } finally {
    await conn.closeDb();
    delete require.cache[key];
    if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
  }
});
