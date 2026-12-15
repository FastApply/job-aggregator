'use strict';
// GoHire rate-limits per IP; the crawler must take its boards one at a time (2026-12-15).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const gohire = require('../src/adapters/gohire');

test('the GoHire adapter caps concurrency and batch', () => {
  assert.equal(gohire.maxConcurrency, 1);
  assert.equal(gohire.maxBatch, 2);
});

test('the crawler applies the smallest adapter cap to its own settings', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../scripts/crawl-companies-local.js'), 'utf8');
  assert.match(src, /const CONCURRENCY = Math\.min\(parseInt\(process\.env\.CONCURRENCY \|\| '8'\), capOf\('maxConcurrency'\)\)/);
  assert.match(src, /const BATCH = Math\.min\(parseInt\(process\.env\.BATCH \|\| '40'\), capOf\('maxBatch'\)\)/);
});
