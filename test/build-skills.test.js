'use strict';
// Skill vocabulary builder (src/enrich/build-skills.js) against real Postgres (TEST_PG_URL).
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildVocabulary } = require('../src/enrich/build-skills');
const { loadEsco } = require('../scripts/load-esco');

// Fake embeddings: texts in the same group get nearly the same vector, groups are orthogonal.
const GROUPS = [
  /microsoft office|ms office|use microsoft office/i,
  /forklift/i,
  /\baws\b|amazon web services/i,
  /python/i,
  /shift supervisor|restaurant shift lead/i,
];
const fakeEmbed = async (texts) => texts.map((t) => {
  const v = new Array(GROUPS.length + 1).fill(0);
  const g = GROUPS.findIndex((re) => re.test(t));
  v[g >= 0 ? g : GROUPS.length] = 1;
  v[GROUPS.length] += 0.05 * (t.length % 7); // a little noise so near-duplicates are not identical
  return v;
});

const ESCO = {
  version: 'v1.2.1',
  skills: [
    { uri: 'e:s/python', label: 'Python (computer programming)', labels: { en: 'Python (computer programming)' }, alt: { en: ['Python'] } },
    { uri: 'e:s/office', label: 'use microsoft office', labels: { en: 'use microsoft office' }, alt: { en: [] } },
    { uri: 'e:s/forklift', label: 'operate forklift', labels: { en: 'operate forklift' }, alt: { en: [] } },
  ],
  occupations: [{ uri: 'e:o/sup', label: 'shift supervisor', code: '5120.1', isco08: '5120', labels: { en: 'shift supervisor' }, alt: { en: [] }, essential: [], optional: [] }],
};

test('Postgres: names resolve by key, ESCO label and meaning; rare names wait; re-runs are stable',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const schema = `build_skills_${process.pid}`;
    const { Client } = require('pg');
    const admin = new Client({ connectionString: process.env.TEST_PG_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_PG_URL);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const c = new Client({ connectionString: url.toString() });
    await c.connect();
    const q = (s, p) => c.query(s, p);
    try {
      await q('CREATE TABLE jobs (id int PRIMARY KEY)');
      const { load, DIR } = require('../src/db/migrations');
      for (const s of load(DIR).find((m) => m.version === '0022').statements) await q(s);
      await loadEsco(q, ESCO, { apply: true });
      const enr = (sha, skills, occ) => q(`INSERT INTO description_enrichments (description_sha1, model, prompt_version, fields) VALUES ($1, 'm', 'v2', $2)`,
        [sha, JSON.stringify({ key_skills: skills.map((name) => ({ name, required: true })), occupation: { title: occ } })]);
      await enr('a', ['Python', 'Microsoft Office', 'AWS', 'Forklift Operation'], 'Shift Supervisor');
      await enr('b', ['python', 'MS Office', 'AWS', 'Forklift operation', 'Obscure Tool'], 'Restaurant Shift Lead');
      await enr('c', ['Microsoft Office', 'Amazon Web Services', 'Amazon Web Services'], 'Restaurant Shift Lead');

      const dry = await buildVocabulary(q, { embed: fakeEmbed, minSeen: 2 });
      assert.equal((await q('SELECT count(*)::int n FROM skills')).rows[0].n, 0, 'dry run writes nothing');
      assert.equal(dry.rare, 1, '"Obscure Tool" seen once waits');

      const t = await buildVocabulary(q, { embed: fakeEmbed, minSeen: 2, apply: true });
      assert.ok(t.applied);
      const resolved = Object.fromEntries((await q(`SELECT n.name_key, s.name, s.esco_skill_id IS NOT NULL AS esco, n.method, n.seen
        FROM skill_names n LEFT JOIN skills s ON s.id = n.skill_id`)).rows.map((r) => [r.name_key, r]));
      assert.equal(resolved.python.method, 'esco_label');
      assert.equal(resolved.python.esco, true);
      assert.equal(resolved.python.seen, 2, 'counted per description');
      assert.equal(resolved['microsoft office'].name, 'Microsoft Office', 'most common spelling names the skill');
      assert.equal(resolved['ms office'].name, 'Microsoft Office', 'merged by meaning');
      assert.equal(resolved['amazon web service'].name, 'AWS', 'merged into the more frequent spelling');
      assert.equal(resolved['forklift operation'].esco, true, 'linked to ESCO by meaning');
      assert.equal(resolved['obscure tool'].name, null, 'unresolved');
      const occ = Object.fromEntries((await q('SELECT name_key, occupation_id IS NOT NULL AS ok, method FROM occupation_names')).rows.map((r) => [r.name_key, r]));
      assert.equal(occ['shift supervisor'].method, 'esco_label');
      assert.equal(occ['restaurant shift lead'].method, 'embedding');

      const skillsBefore = (await q('SELECT id, name FROM skills ORDER BY id')).rows;
      const again = await buildVocabulary(q, { embed: fakeEmbed, minSeen: 2, apply: true });
      assert.equal(again.newSkills, 0, 'a re-run creates nothing new');
      assert.deepEqual((await q('SELECT id, name FROM skills ORDER BY id')).rows, skillsBefore);
    } finally {
      await c.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.end();
    }
  });
