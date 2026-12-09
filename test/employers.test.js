'use strict';
/**
 * Phase 2.2 employers: grouping (src/utils/employer-key.js) and the assignment pass
 * (src/tasks/assign-employers.js, migrations/0017). The pass runs against a real Postgres only when
 * TEST_PG_URL is set, in a throwaway schema.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { hostOf, nameCore, isPlatformHost, employerKeys } = require('../src/utils/employer-key');
const { assignEmployers, employerValues } = require('../src/tasks/assign-employers');
const { load, DIR } = require('../src/db/migrations');

test('host: scheme, path, port and the www./careers./jobs. prefix go; junk is no host', () => {
  assert.equal(hostOf('https://www.Stripe.com/jobs?x=1'), 'stripe.com');
  assert.equal(hostOf('careers.jnj.com'), 'jnj.com');
  assert.equal(hostOf('jobs.careers.acme.io:443'), 'acme.io');
  assert.equal(hostOf('hcwp.fa.us2.oraclecloud.com'), 'hcwp.fa.us2.oraclecloud.com');
  for (const v of ['', 'unknown', 'example.invalid', 'not a host']) assert.equal(hostOf(v), null, v);
});

test('platform hosts are told from employer websites', () => {
  for (const h of ['eaton.eightfold.ai', 'x.careerplug.com', 'hcwp.fa.us2.oraclecloud.com', 'boards.greenhouse.io', 'simplify.jobs'])
    assert.equal(isPlatformHost(h), true, h);
  for (const h of ['stripe.com', 'jnj.com', 'charter.com']) assert.equal(isPlatformHost(h), false, h);
});

test('name core: variants of one employer agree, generic names have none', () => {
  assert.equal(nameCore("Kohl's"), 'kohls');
  assert.equal(nameCore('KOHLS'), 'kohls');
  assert.equal(nameCore("Kohl's Stores"), 'kohls');
  assert.equal(nameCore('Celebree School of Ashburn'), 'celebree');
  assert.equal(nameCore('Grünenthal GmbH'), 'grunenthal');
  assert.equal(nameCore('The Pittsburgh Paints Company'), 'pittsburgh');
  assert.equal(nameCore('St. Olaf College'), 'st olaf', 'a short first word takes the next');
  for (const n of ['Careers', 'Overview', 'Company', '', '  ', '1234']) assert.equal(nameCore(n), null, n);
});

test('boards join on a tenant host and a name core; employer websites and shared hosts never join', () => {
  const b = (id, company_name, domain) => ({ id, company_name, domain });
  const shared = [1, 2, 3, 4, 5, 6].map((i) => b(100 + i, ['Acme', 'Beta', 'Gamma', 'Delta', 'Omega', 'Acme Two'][i - 1], 'jobs.workable.com'));
  const { keys, sharedHosts } = employerKeys([
    b(1, 'Coherent Corp.', 'hcwp.fa.us2.oraclecloud.com'), b(2, 'Coherent India', 'hcwp.fa.us2.oraclecloud.com'),
    b(3, 'Summit Fire', 'hcwp.fa.us2.oraclecloud.com'),                    // same host, other core
    b(4, 'Charter', 'charter.com'), b(5, 'Charter Australia Pty Ltd', 'charter.com'),   // website: no join
    b(6, 'Careers', 'hcwp.fa.us2.oraclecloud.com'),                        // no name core
    ...shared,
  ]);
  assert.equal(keys.get(1), 'host:hcwp.fa.us2.oraclecloud.com|coherent');
  assert.equal(keys.get(2), keys.get(1));
  assert.notEqual(keys.get(3), keys.get(1));
  assert.equal(keys.get(4), 'board:4');
  assert.equal(keys.get(5), 'board:5');
  assert.equal(keys.get(6), 'board:6');
  assert.ok(sharedHosts.has('workable.com'), 'jobs.workable.com: five name cores');
  assert.equal(keys.get(101), 'board:101', 'Acme and Acme Two on a shared host stay apart');
  assert.equal(keys.get(106), 'board:106');
});

test('employer values: the busiest board names it; a platform host is never its website', () => {
  assert.deepEqual(employerValues([
    { id: 2, company_name: 'Coherent India', domain: 'hcwp.fa.us2.oraclecloud.com', logo_url: null, jobs: 10 },
    { id: 1, company_name: ' Coherent Corp. ', domain: 'coherent.com', logo_url: 'https://l/c.png', jobs: 40 },
  ]), { name: 'Coherent Corp.', domain: 'coherent.com', logo_url: 'https://l/c.png' });
  assert.equal(employerValues([{ id: 1, company_name: 'X', domain: 'x.careerplug.com', jobs: 0 }]).domain, null);
});

test('Postgres: the pass creates, points, follows merged boards, keeps overrides, and is idempotent',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `employers_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q(`CREATE TABLE companies (id int PRIMARY KEY, company_name text, domain text, career_url text, logo_url text,
                last_crawl_jobs int, canonical_id int)`);
      for (const v of ['0017', '0019', '0020']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO companies VALUES
        (1, 'Coherent Corp.', 'hcwp.fa.us2.oraclecloud.com', null, null, 40, null),
        (2, 'Coherent India', 'hcwp.fa.us2.oraclecloud.com', null, 'https://l/c.png', 10, null),
        (3, 'Stripe', 'stripe.com', null, null, 500, null),
        (4, 'Stripe (old row)', 'stripe.com', null, null, 0, 3)`);

      const dry = await assignEmployers(q, { apply: false });
      assert.equal(dry.toCreate, 2);
      assert.equal((await q('SELECT count(*)::int n FROM employers')).rows[0].n, 0, 'a dry run writes nothing');

      const t = await assignEmployers(q, { apply: true });
      assert.equal(t.created, 2);
      assert.equal(t.pointed, 3);
      assert.equal(t.merged, 1);
      const rows = (await q(`SELECT c.id, e.key, e.name, e.domain, e.logo_url FROM companies c JOIN employers e ON e.id = c.employer_id ORDER BY c.id`)).rows;
      assert.equal(rows[0].key, rows[1].key, 'the two Coherent sites are one employer');
      assert.deepEqual([rows[0].name, rows[0].domain, rows[0].logo_url], ['Coherent Corp.', null, 'https://l/c.png']);
      assert.deepEqual([rows[2].key, rows[2].name, rows[2].domain], ['board:3', 'Stripe', 'stripe.com']);
      assert.equal(rows[3].key, 'board:3', 'a merged board takes its main board\'s employer');
      assert.equal(t.displayNames, 2);
      assert.deepEqual((await q('SELECT display_name FROM employers ORDER BY display_name')).rows.map((r) => r.display_name),
        ['Coherent', 'Stripe'], "display names drop 'Corp.'");

      // A later phase set the name; a board rename must not overwrite it.
      await q("UPDATE employers SET name = 'Coherent', name_source = 'clean' WHERE key LIKE 'host:%'");
      await q("UPDATE companies SET company_name = 'Coherent Corporation' WHERE id = 1");
      const again = await assignEmployers(q, { apply: true });
      assert.deepEqual([again.created, again.refreshed, again.pointed, again.merged, again.displayNames], [0, 0, 0, 0, 0]);
      assert.equal((await q("SELECT name FROM employers WHERE key LIKE 'host:%'")).rows[0].name, 'Coherent');
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });
