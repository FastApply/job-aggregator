'use strict';
// Phase 3 groundwork: migrations 0022/0023, the ESCO loader and the skill-name matcher.
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, DIR } = require('../src/db/migrations');
const { loadEsco } = require('../scripts/load-esco');
const { normalize, buildIndex, mapNames } = require('../src/enrich/skill-map');

const ESCO = {
  version: 'v1.2.1',
  skills: [
    { uri: 'esco:s/python', label: 'Python (computer programming)', labels: { en: 'Python (computer programming)', sv: 'Python' }, alt: { en: ['Python'] }, type: 'knowledge', reuse: 'cross-sector' },
    { uri: 'esco:s/sql', label: 'SQL', labels: { en: 'SQL' }, alt: { en: ['structured query language'] }, type: 'knowledge' },
    { uri: 'esco:s/lead', label: 'lead a team', labels: { en: 'lead a team' }, alt: { en: ['team leadership', 'leading teams'] }, type: 'skill' },
    // Two concepts both claiming "support" as an alternative label: ambiguous, maps to neither.
    { uri: 'esco:s/a', label: 'technical support', labels: { en: 'technical support' }, alt: { en: ['support'] } },
    { uri: 'esco:s/b', label: 'customer support', labels: { en: 'customer support' }, alt: { en: ['support'] } },
  ],
  occupations: [
    { uri: 'esco:o/dev', label: 'software developer', code: '2512.4', isco08: '2512', labels: { en: 'software developer' }, alt: { en: ['programmer', 'software engineer'] }, essential: ['esco:s/python', 'esco:s/missing'], optional: ['esco:s/sql'] },
  ],
};

test('normalisation keeps technical names apart and plurals together', () => {
  assert.equal(normalize('C++'), 'c++');
  assert.equal(normalize('.NET'), '.net');
  assert.equal(normalize('CI/CD'), 'ci/cd');
  assert.equal(normalize('Databases'), normalize('database'));
  assert.equal(normalize('Analysis'), 'analysis');
  assert.equal(normalize(' R&D '), 'r and d');
});

test('names map by preferred, alternative and unqualified labels; ambiguity maps to nothing', () => {
  const s = buildIndex(ESCO.skills);
  assert.equal(s.ambiguous, 1);
  const m = mapNames(['Python', 'python (programming)', 'Team Leadership', 'Structured Query Language', 'Support', 'Kubernetes'], s);
  assert.deepEqual(m.mapped.map((x) => x.uri), ['esco:s/python', 'esco:s/lead', 'esco:s/sql'], 'duplicates collapse to one concept');
  assert.deepEqual(m.unmapped, ['Support', 'Kubernetes']);
  const o = buildIndex(ESCO.occupations);
  assert.equal(mapNames(['Software Engineer'], o).mapped[0].uri, 'esco:o/dev');
});

test('Postgres: migrations create the tables and columns; ESCO loads idempotently with skill ids',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `enrich_ground_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q('CREATE TABLE jobs (id int PRIMARY KEY, description text)');
      for (const v of ['0022', '0023']) {
        const m = load(DIR).find((x) => x.version === v);
        assert.ok(m, `migration ${v} exists`);
        for (const s of m.statements) await q(s);
      }
      const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'jobs'`, [schema])).rows.map((r) => r.column_name);
      for (const col of ['description_sha1', 'skill_ids', 'occupation_id', 'job_function', 'years_experience_min', 'enriched_at']) assert.ok(cols.includes(col), col);
      const dry = await loadEsco(q, ESCO);
      assert.equal(dry.applied, false);
      assert.equal((await q('SELECT count(*)::int n FROM esco_skills')).rows[0].n, 0, 'dry run writes nothing');

      await loadEsco(q, ESCO, { apply: true });
      const ids1 = (await q('SELECT uri, id FROM esco_skills ORDER BY uri')).rows;
      await loadEsco(q, { ...ESCO, skills: ESCO.skills.map((s) => (s.uri === 'esco:s/sql' ? { ...s, label: 'SQL (renamed)' } : s)) }, { apply: true });
      assert.deepEqual((await q('SELECT uri, id FROM esco_skills ORDER BY uri')).rows, ids1, 'ids stable across reloads');
      assert.equal((await q("SELECT label FROM esco_skills WHERE uri = 'esco:s/sql'")).rows[0].label, 'SQL (renamed)');

      const occ = (await q('SELECT isco08, essential_skill_ids, optional_skill_ids FROM esco_occupations')).rows[0];
      const idOf = Object.fromEntries(ids1.map((r) => [r.uri, r.id]));
      assert.equal(occ.isco08, '2512');
      assert.deepEqual(occ.essential_skill_ids, [idOf['esco:s/python']], 'unknown skill uris are dropped');
      assert.deepEqual(occ.optional_skill_ids, [idOf['esco:s/sql']]);

      // Our skills link to ESCO optionally; LLM names resolve to our skills.
      const sk = (await q(`INSERT INTO skills (name, name_key, kind, esco_skill_id, esco_similarity) VALUES
        ('Python', 'python', 'tool', $1, 1), ('AWS', 'aws', 'tool', NULL, NULL) RETURNING id`, [idOf['esco:s/python']])).rows;
      await q("INSERT INTO skill_names (name_key, example, skill_id, method, similarity) VALUES ('amazon web service', 'Amazon Web Services', $1, 'embedding', 0.91)", [sk[1].id]);
      await assert.rejects(q("INSERT INTO skills (name, name_key) VALUES ('python', 'python')"), /duplicate key/);
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });
