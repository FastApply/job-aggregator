'use strict';
// Phase 3 enrichment in the API and the search index: fields attached to every job, skill names
// resolved to our vocabulary, filters on both search paths, off until MEILI_ENRICHMENT_FILTERS=1.
const test = require('node:test');
const assert = require('node:assert/strict');
const meili = require('../src/utils/meili');
const { buildFilter } = require('../src/db/repositories/jobs-search');

test('search documents carry the enrichment fields; filtering on them is off by default', () => {
  const doc = meili.toDocument({ id: 1, title: 't', ats: 'greenhouse', job_function: 'Data & AI', occupation_label: 'data engineer',
    skill_names: ['Python', 'SQL'], years_experience_min: 3, education_min: 'bachelor', credentials: ['AWS Certified'] });
  assert.deepEqual([doc.job_function, doc.occupation, doc.skills, doc.years_experience_min, doc.education_min, doc.credentials],
    ['Data & AI', 'data engineer', ['Python', 'SQL'], 3, 'bachelor', ['AWS Certified']]);
  const bare = meili.toDocument({ id: 2, title: 't', ats: 'lever' });
  assert.deepEqual([bare.skills, bare.credentials, bare.job_function], [[], [], null]);
  assert.equal(meili.enrichmentFilters, false, 'a deploy must not trigger the full re-index');
  assert.match(meili.INDEX_ENRICH_SELECT, /skill_names/);
});

test('search path: skills filter on canonical names; unknown skills match nothing; function and education', () => {
  const f = buildFilter({ skills: 'MS Office', skillNames: ['Microsoft Office'], jobFunction: 'Data & AI,Design', education: 'bachelor' });
  assert.match(f.filter, /\(skills = "Microsoft Office"\)/);
  assert.match(f.filter, /\(job_function = "Data & AI" OR job_function = "Design"\)/);
  assert.match(f.filter, /\(education_min = "bachelor"\)/);
  assert.match(buildFilter({ skills: 'Nope', skillNames: [] }).filter, /skills = "__no_such_skill__"/);
});

test('Postgres path: the same filters as SQL clauses', () => {
  const { _buildFilters } = require('../src/db/repositories/jobs');
  const none = _buildFilters({ skills: 'Nope', skillIds: [] });
  assert.ok(none.clauses.includes('1 = 0'), 'unresolved skills match nothing');
  const r = _buildFilters({ jobFunction: 'Design', education: 'master,doctorate' });
  assert.ok(r.clauses.includes('j.job_function IN (?)'));
  assert.ok(r.clauses.includes('j.education_min IN (?, ?)'));
  assert.deepEqual(r.params.slice(-3), ['Design', 'master', 'doctorate']);
});

test('the route refuses enrichment filters while they are off, instead of ignoring them', async () => {
  const router = require('../src/api/routes/jobs');
  const layer = router.stack.find((l) => l.route && l.route.path === '/api/jobs' && l.route.methods.get);
  for (const query of [{ skills: 'Python' }, { job_function: 'Design' }, { education: 'bachelor' }]) {
    let status = 200, body = null;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; }, set() { return this; }, setHeader() {} };
    await layer.route.stack[0].handle({ query, path: '/api/jobs' }, res, () => {});
    assert.equal(status, 400, JSON.stringify(query));
    assert.match(body.error, /not available yet/);
  }
});

test('Postgres: a page of jobs gets its enrichment; skill names resolve through the vocabulary', { skip: !process.env.TEST_PG_URL }, async () => {
  const schema = `enrich_api_${process.pid}`;
  const { Client } = require('pg');
  const admin = new Client({ connectionString: process.env.TEST_PG_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.TEST_PG_URL);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();
  for (const k of Object.keys(require.cache)) if (k.includes('/src/db/')) delete require.cache[k];
  const { query, closeDb } = require('../src/db/connection');
  const { withEnrichment, resolveSkills } = require('../src/db/repositories/job-enrichment');
  try {
    await query('CREATE TABLE jobs (id int PRIMARY KEY)');
    const { load, DIR } = require('../src/db/migrations');
    for (const v of ['0022', '0024']) for (const s of load(DIR).find((m) => m.version === v).statements) await query(s);
    await query("INSERT INTO esco_occupations (id, uri, label, isco08, esco_version) VALUES (9, 'u:o', 'data engineer', '2511', 'v')");
    await query("INSERT INTO skills (id, name, name_key) VALUES (11, 'Microsoft Office', 'microsoft office'), (12, 'Python', 'python')");
    await query("INSERT INTO skill_names (name_key, example, skill_id, method) VALUES ('ms office', 'MS Office', 11, 'embedding')");
    await query(`INSERT INTO jobs (id, job_function, occupation_id, skill_ids, years_experience_min, education_min, credentials)
      VALUES (1, 'Data & AI', 9, '{12,11}', 3, 'bachelor', '{"AWS Certified"}'), (2, NULL, NULL, NULL, NULL, NULL, NULL)`);
    const rows = await withEnrichment([{ id: 1, title: 'a' }, { id: 2, title: 'b' }, { id: 3, title: 'gone' }]);
    assert.deepEqual(rows[0].skill_names, ['Microsoft Office', 'Python']);
    assert.deepEqual([rows[0].occupation_label, rows[0].occupation_isco08, rows[0].education_min, rows[0].credentials], ['data engineer', '2511', 'bachelor', ['AWS Certified']]);
    assert.equal(rows[1].skill_names, null);
    assert.equal(rows[2].title, 'gone', 'a job missing from the table passes through');
    // What the index writers select (meili-sync, meili-backfill) is valid against the schema.
    await query('CREATE TABLE companies (id int PRIMARY KEY, employer_id int, company_name text, domain text, ats_slug text, logo_url text)');
    await query('CREATE TABLE employers (id int PRIMARY KEY, display_name text)');
    await query('ALTER TABLE jobs ADD COLUMN company_id int');
    const { rows: docs } = await query(`SELECT j.id, ${meili.INDEX_COMPANY_SELECT}, ${meili.INDEX_ENRICH_SELECT}
      FROM jobs j LEFT JOIN companies c ON c.id = j.company_id ${meili.INDEX_COMPANY_JOIN} ${meili.INDEX_ENRICH_JOIN} ORDER BY j.id`);
    assert.deepEqual(docs[0].skill_names, ['Microsoft Office', 'Python']);
    assert.equal(docs[0].occupation_label, 'data engineer');
    const r = await resolveSkills(['MS Office', 'python', 'Nonexistent']);
    assert.deepEqual(r.names.sort(), ['Microsoft Office', 'Python']);
    assert.deepEqual(r.ids.sort(), [11, 12]);
  } finally {
    await closeDb();
    for (const k of Object.keys(require.cache)) if (k.includes('/src/db/')) delete require.cache[k];
    if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});
