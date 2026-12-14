'use strict';
/**
 * `match=title` when the search index cannot answer: the database must hold the same line, and
 * the route must pass the parameters through.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-match-'));
delete process.env.DATABASE_URL;
delete process.env.MEILI_HOST;
process.env.DATABASE_PATH = path.join(dir, 't.db');

let sqliteOk = true;
try { require('better-sqlite3'); new (require('better-sqlite3'))(':memory:').close(); } catch { sqliteOk = false; }

test('the database fallback matches titles only', { skip: !sqliteOk && 'better-sqlite3 is not built for this Node' }, async () => {
  const express = require('express');
  const { migrate, jobsRepo, companiesRepo, closeDb } = require('../src/db');
  const app = express();
  app.use(require('../src/api/routes/jobs'));
  const server = app.listen(0);
  try {
    await migrate();
    const c = await companiesRepo.createFromCrawl({ ats: 'lever', atsSlug: 'acme', origin: 'crawl' });
    const titles = ['Head of Product', 'Head, Product Growth', 'Head of Logistics', 'Director of Product', 'Front End Developer', 'Développeur Web'];
    await jobsRepo.syncForCompany(c.id, 'lever', titles.map((title, i) => ({
      external_id: `lever_${i}`,
      title,
      url: `https://jobs.lever.co/acme/${i}`,
      location: 'Doha, Qatar',
      description: '<p>Own the product. Head of the team.</p>',
    })));
    const found = async (params) => {
      const url = `http://127.0.0.1:${server.address().port}/api/jobs?${new URLSearchParams(params)}`;
      const body = await (await fetch(url)).json();
      return body.data.map((j) => j.title).sort();
    };
    assert.deepEqual(await found({ q: 'head of product', match: 'title' }),
      ['Head of Product', 'Head, Product Growth']);
    assert.deepEqual(await found({ q: '"head of product"', match: 'title' }), ['Head of Product']);
    assert.deepEqual(await found({ q: 'head of product,director of product', match: 'title', must: 'growth' }),
      ['Head, Product Growth']);
    assert.deepEqual(await found({ must: 'logistics', match: 'title' }), ['Head of Logistics']);
    // Known limits of the fallback, unlike the index path: it keeps accents and does not join a
    // title's words.
    assert.deepEqual(await found({ q: 'frontend developer', match: 'title' }), []);
    assert.deepEqual(await found({ q: 'developpeur', match: 'title' }), []);
    assert.deepEqual(await found({ q: 'développeur', match: 'title' }), ['Développeur Web']);
    assert.deepEqual(await found({ must: '&', match: 'title' }), []);
  } finally {
    server.close();
    await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
