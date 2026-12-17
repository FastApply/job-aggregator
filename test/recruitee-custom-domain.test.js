'use strict';
// Recruitee boards on the employer's own domain (careers.distribusion.com) serve /api/offers there.
const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../src/adapters/recruitee');

test('recruitee: a plain slug is {slug}.recruitee.com, a domain is used as is', () => {
  assert.equal(r.boardHost('acme'), 'acme.recruitee.com');
  assert.equal(r.boardHost('careers.distribusion.com'), 'careers.distribusion.com');
  assert.equal(r.boardHost('Jobs.SoftGames.de'), 'jobs.softgames.de');
  assert.throws(() => r.boardHost('bad host.com'), /404/);
});

test('recruitee: a custom-domain board is fetched from its own host', async () => {
  const real = global.fetch;
  const urls = [];
  global.fetch = async (url) => { urls.push(String(url)); return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ offers: [{ id: 7, slug: 'dev', title: 'Dev' }] }) }; };
  try {
    const out = await r.fetchJobs('careers.distribusion.com');
    assert.equal(out.jobs[0].url, 'https://careers.distribusion.com/o/dev');
  } finally { global.fetch = real; }
  assert.deepEqual(urls, ['https://careers.distribusion.com/api/offers']);
});
