'use strict';
// JSON Lines safe for job text holding U+2028/U+2029 (src/utils/jsonl.js): readline split those
// lines in the 2026-12-10 export.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { toJsonLine, readJsonl } = require('../src/utils/jsonl');

const JOB = { id: 1, title: 'Enquêteur / Collecteur de données à\u2028Paris', description: 'a\u2029b\r\nc' };

test('written lines escape the separators and parse back unchanged', () => {
  const line = toJsonLine(JOB);
  assert.ok(!/[\u2028\u2029]/.test(line));
  assert.deepEqual(JSON.parse(line), JOB);
});

test('the reader splits on \\n only, so files written before the fix still read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-'));
  const raw = [JSON.stringify(JOB), JSON.stringify({ id: 2 }), toJsonLine({ id: 3, x: '\u2028' })].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'a.jsonl.gz'), zlib.gzipSync(raw.slice(0, 40)));
  fs.appendFileSync(path.join(dir, 'a.jsonl.gz'), zlib.gzipSync(raw.slice(40))); // two gzip members, like the export
  const rows = [];
  for await (const r of readJsonl(path.join(dir, 'a.jsonl.gz'))) rows.push(r);
  assert.deepEqual(rows.map((r) => r.id), [1, 2, 3]);
  assert.equal(rows[0].title, JOB.title);
  fs.rmSync(dir, { recursive: true, force: true });
});
