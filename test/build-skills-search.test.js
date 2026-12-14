'use strict';
// The meaning-based part of the vocabulary build (src/enrich/build-skills.js) without Postgres:
// a name merges into a skill founded earlier in the same pass, and a shared vector cache means a
// second call (the lane's next chunk) embeds nothing it has already embedded.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildVocabulary } = require('../src/enrich/build-skills');

// Group by first word: same group -> nearly the same vector, groups orthogonal.
const GROUPS = ['kubernetes', 'welding', 'payroll', 'python'];
let embedded = [];
const embed = async (texts) => {
  embedded.push(...texts);
  return texts.map((t) => {
    const v = new Array(GROUPS.length + 1).fill(0);
    const g = GROUPS.indexOf(t.toLowerCase().split(/\W/)[0]);
    v[g >= 0 ? g : GROUPS.length] = 1;
    v[GROUPS.length] += 0.01 * (t.length % 5);
    return v;
  });
};

function fakeDb(rows) {
  const writes = {};
  let id = 100;
  const q = async (sql, p = []) => {
    if (/FROM description_enrichments/.test(sql)) return { rows: rows.filter((r) => r.description_sha1 > p[0]).slice(0, p[1]) };
    if (/FROM esco_skills/.test(sql)) return { rows: [{ id: 1, uri: 'e:weld', label: 'weld metal', labels: { en: 'welding metal parts' }, alt_labels: { en: [] } }] };
    if (/FROM esco_occupations|FROM skills|FROM skill_names|FROM occupation_names/.test(sql)) return { rows: [] };
    if (/INSERT INTO skills/.test(sql)) { writes.skills = p; return { rows: p[1].map((k) => ({ id: id++, name_key: k })) }; }
    if (/INSERT INTO skill_names/.test(sql)) { writes.names = p; return { rows: [] }; }
    if (/INSERT INTO occupation_names/.test(sql)) return { rows: [] };
    throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
  };
  return { q, writes };
}

const ROWS = [
  { description_sha1: 'a1', ks: [{ name: 'Kubernetes' }, { name: 'Welding' }], occ: null },
  { description_sha1: 'a2', ks: [{ name: 'Kubernetes' }, { name: 'Welding' }], occ: null },
  { description_sha1: 'a3', ks: [{ name: 'Kubernetes orchestration' }], occ: null },
  { description_sha1: 'a4', ks: [{ name: 'Payroll' }], occ: null },
];

test('a variant merges into a skill founded earlier in the same pass; ESCO links hold', async () => {
  for (const threads of [0, 2]) {
    const { q, writes } = fakeDb(ROWS);
    const t = await buildVocabulary(q, { embed, apply: true, minSeen: 2, threads });
    assert.equal(t.created, 2, 'Kubernetes and Welding found skills');
    assert.equal(t.merged, 1, '"Kubernetes orchestration" joins Kubernetes');
    assert.equal(t.rare, 1, 'Payroll, seen once, waits');
    assert.equal(t.escoLinked, 1, 'Welding links to the ESCO welding skill');
    const [keys, , skillIds, methods] = writes.names;
    const skillOf = Object.fromEntries(keys.map((k, i) => [k, [skillIds[i], methods[i]]]));
    assert.equal(skillOf['kubernetes orchestration'][0], skillOf.kubernete[0], 'same skill as Kubernetes (key: kubernete)');
    assert.equal(skillOf['kubernetes orchestration'][1], 'embedding');
    assert.equal(skillOf.payroll[0], null);
  }
});

test('with a shared vector cache the next call embeds only new texts', async () => {
  const cache = new Map();
  embedded = [];
  await buildVocabulary(fakeDb(ROWS).q, { embed, minSeen: 2, vectorCache: cache, threads: 0 });
  const first = embedded.length;
  assert.ok(first > 0);
  await buildVocabulary(fakeDb(ROWS).q, { embed, minSeen: 2, vectorCache: cache, threads: 0 });
  assert.equal(embedded.length, first, 'nothing embedded twice');
  await buildVocabulary(fakeDb([...ROWS, { description_sha1: 'a5', ks: [{ name: 'Python' }], occ: null }]).q,
    { embed, minSeen: 1, vectorCache: cache, threads: 0 });
  assert.deepEqual(embedded.slice(first), ['Python'], 'only the new name');
});
