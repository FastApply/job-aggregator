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

test('a recorded GoHire wait is restored by a new process, and only while it is still ahead', () => {
  const ahead = new Date(Date.now() + 3 * 3600e3).toISOString();
  const past = new Date(Date.now() - 60e3).toISOString();
  const far = new Date(Date.now() + 3 * 86400e3).toISOString();
  assert.equal(gohire.restoreBlock(`GoHire rate limited: 24 hour wait until ${past} (retry)`), 0);
  assert.equal(gohire.restoreBlock(`GoHire rate limited: 24 hour wait until ${far} (retry)`), 0);
  assert.equal(gohire.restoreBlock('GoHire rate limited: the host asked for a 24 hour wait (retry)'), 0);
  assert.equal(gohire.restoreBlock(null), 0);
  assert.equal(gohire.restoreBlock(`GoHire rate limited: 24 hour wait until ${ahead} (retry)`), Date.parse(ahead));
});

test('while blocked, GoHire is not contacted and the error says until when', async () => {
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; throw new Error('should not be called'); };
  try {
    await assert.rejects(gohire.fetchJobs('hydra-host-uwnxgabz'), (e) => {
      assert.match(e.message, /^GoHire rate limited: 24 hour wait until \S+Z \(retry\)$/);
      const { classifyCrawlError } = require('../scripts/crawl-companies-local');
      assert.equal(classifyCrawlError(e.message), 'throttled');
      return true;
    });
    assert.equal(calls, 0);
  } finally { global.fetch = realFetch; }
});
