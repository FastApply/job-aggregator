'use strict';
/**
 * Grow our skill vocabulary (skills) and resolve every name the LLM wrote (skill_names,
 * occupation_names) from the stored enrichments (description_enrichments). Re-runnable: names
 * already resolved keep their skill; new names are placed, most frequent first.
 *
 * A skill name is resolved, in order, to:
 *   1. the skill with the same normalised key (src/enrich/skill-map.js normalize);
 *   2. an ESCO preferred/alternative label (exact): the skill linked to that ESCO concept, created
 *      if needed (esco_similarity 1);
 *   3. with embeddings: the existing skill closest in meaning when similarity >= mergeSim
 *      ("MS Office" -> "Microsoft Office"), else a new skill, linked to the closest ESCO skill
 *      only when similarity >= escoSim.
 * A name seen in fewer than minSeen descriptions may join an existing skill (steps 1-3) but never
 * founds a new one: it stays unresolved until it recurs, so one-off noise does not become
 * vocabulary. Thresholds from 2026-12-10 trials on real LLM output: merges >= 0.92 were right
 * ("MS Office" -> "Microsoft Office", "PowerBI" -> "Power BI"); ESCO links were right from 0.88
 * and mixed at 0.85-0.87 ("Blueprint reading" -> "interpret circuit diagrams"), hence escoSim 0.88.
 *
 * Occupation titles resolve to ESCO occupations by exact label, else by embedding >= occSim. The
 * minSeen rule does not apply: they map onto a fixed list, so a rare title adds no noise.
 *
 * embed(texts) -> Promise<number[][]> (unit vectors not required). Without it, steps 1-2 run and
 * every other name seen at least minSeen times becomes a skill of its own (no merging by meaning).
 * vectorCache (a Map, optional) keeps unit vectors across calls: the lane builds the vocabulary once
 * per chunk of texts and must not reload 100k skill vectors each time. Similarity search runs in
 * worker threads (src/enrich/nearest.js; `threads`, default VOCAB_THREADS or up to 4).
 */
const { normalize, buildIndex } = require('./skill-map');
const { pack, nearestMany } = require('./nearest');

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = (v) => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, (x) => x / n); };
const escoText = (e) => [e.labels?.en || e.label, ...((e.alt_labels?.en) || []).slice(0, 4)].join('; ');

/** Unit vectors for texts, through the cache when one is given (only uncached texts are embedded). */
async function unitVectors(embed, texts, cache) {
  if (!cache) return (await embed(texts)).map(unit);
  const miss = [...new Set(texts.filter((t) => !cache.has(t)))];
  if (miss.length) (await embed(miss)).forEach((v, i) => cache.set(miss[i], unit(v)));
  return texts.map((t) => cache.get(t));
}

/** For each vector in `vecs`, the closest of `against`: { at, sim } arrays (worker threads). */
async function nearestAll(vecs, against, threads) {
  const dims = (vecs[0] || against[0] || []).length;
  return nearestMany(pack(vecs, dims), pack(against, dims), { dims, count: vecs.length, rows: against.length, threads });
}

function nearest(vec, vecs) {
  let best = -1, at = -1;
  for (let i = 0; i < vecs.length; i++) { const d = dot(vec, vecs[i]); if (d > best) { best = d; at = i; } }
  return { at, sim: best };
}

/** Count names per normalised key over stored enrichments: { skills: Map, occupations: Map } of key -> { example, seen }. */
async function collectNames(q, { batch = 5000, shas = null } = {}) {
  const skills = new Map(), occupations = new Map();
  const bump = (map, name) => {
    const key = normalize(name);
    if (!key) return;
    const cur = map.get(key) || { example: name, seen: 0, spellings: new Map() };
    cur.seen++;
    cur.spellings.set(name, (cur.spellings.get(name) || 0) + 1);
    map.set(key, cur);
  };
  let last = '';
  for (;;) {
    // shas: only these texts (the hourly run's new results); otherwise every stored result.
    const { rows } = await q(`SELECT description_sha1, fields->'key_skills' AS ks, fields->'occupation'->>'title' AS occ
      FROM description_enrichments WHERE description_sha1 > $1 ${shas ? 'AND description_sha1 = ANY($3::text[])' : ''}
      ORDER BY description_sha1 LIMIT $2`, shas ? [last, batch, shas] : [last, batch]);
    if (!rows.length) break;
    last = rows[rows.length - 1].description_sha1;
    for (const r of rows) {
      const seenHere = new Set();
      for (const k of r.ks || []) { const key = normalize(k.name); if (key && !seenHere.has(key)) { seenHere.add(key); bump(skills, k.name); } }
      if (r.occ) bump(occupations, r.occ);
    }
  }
  for (const m of [skills, occupations]) for (const v of m.values()) {
    v.example = [...v.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0]; // most common spelling names the skill
    delete v.spellings;
  }
  return { skills, occupations };
}

async function buildVocabulary(q, { embed = null, apply = false, minSeen = 2, mergeSim = 0.92, escoSim = 0.88, occSim = 0.85,
  shas = null, vectorCache = null, threads, log = () => {} } = {}) {
  // shas = an incremental pass over new results only: their counts ADD to the stored ones.
  const incremental = !!shas;
  const names = await collectNames(q, { shas });
  // The rare-name rule reads the running total: stored count + this pass's (writes add only the new).
  if (incremental && names.skills.size) {
    const { rows } = await q('SELECT name_key, seen FROM skill_names WHERE name_key = ANY($1::text[])', [[...names.skills.keys()]]);
    const stored = new Map(rows.map((r) => [r.name_key, r.seen]));
    for (const [k, v] of names.skills) v.total = v.seen + (stored.get(k) || 0);
  }
  const esco = (await q('SELECT id, uri, label, labels, alt_labels FROM esco_skills')).rows;
  const escoOcc = (await q('SELECT id, uri, label, labels, alt_labels FROM esco_occupations')).rows;
  const escoIdByUri = new Map(esco.map((e) => [e.uri, e.id]));
  const occIdByUri = new Map(escoOcc.map((e) => [e.uri, e.id]));
  const toConcept = (e) => ({ uri: e.uri, label: e.label, labels: e.labels, alt: e.alt_labels });
  const skillLabelIdx = buildIndex(esco.map(toConcept));
  const occLabelIdx = buildIndex(escoOcc.map(toConcept));

  const skills = (await q('SELECT id, name, name_key, esco_skill_id FROM skills')).rows;
  const byKey = new Map(skills.map((s) => [s.name_key, s]));
  const byEsco = new Map(skills.filter((s) => s.esco_skill_id).map((s) => [s.esco_skill_id, s]));
  const resolved = new Map((await q('SELECT name_key, skill_id FROM skill_names WHERE skill_id IS NOT NULL')).rows.map((r) => [r.name_key, r.skill_id]));
  const occResolved = new Map((await q('SELECT name_key, occupation_id FROM occupation_names WHERE occupation_id IS NOT NULL')).rows.map((r) => [r.name_key, r.occupation_id]));

  const totals = { names: names.skills.size, alreadyResolved: 0, exact: 0, escoLabel: 0, merged: 0, created: 0, escoLinked: 0, rare: 0,
    occupations: names.occupations.size, occLabel: 0, occEmbedding: 0, occUnresolved: 0, samples: { merged: [], linked: [] } };
  const newSkills = [];      // { tmpId, name, name_key, esco_skill_id, esco_similarity, jobs_seen }
  const nameRows = new Map(); // name_key -> { example, skill (object or tmp), method, similarity, seen }
  let tmp = -1;
  const createSkill = (name, key, escoId, sim, seen) => {
    const s = { id: tmp--, name, name_key: key, esco_skill_id: escoId, esco_similarity: sim, jobs_seen: seen, isNew: true };
    newSkills.push(s); byKey.set(key, s); if (escoId) byEsco.set(escoId, s);
    return s;
  };

  // Most frequent first, so a common spelling founds the skill that rarer variants merge into.
  const pending = [...names.skills.entries()].sort((a, b) => b[1].seen - a[1].seen);
  const forEmbedding = [];
  for (const [key, v] of pending) {
    if (resolved.has(key)) { totals.alreadyResolved++; nameRows.set(key, { ...v, skillId: resolved.get(key), method: null }); continue; }
    if (byKey.has(key)) { totals.exact++; nameRows.set(key, { ...v, skill: byKey.get(key), method: 'exact', similarity: 1 }); continue; }
    const uri = skillLabelIdx.index.get(key);
    if (uri) {
      const escoId = escoIdByUri.get(uri);
      const s = byEsco.get(escoId) || createSkill(v.example, key, escoId, 1, v.seen);
      totals.escoLabel++;
      nameRows.set(key, { ...v, skill: s, method: 'esco_label', similarity: 1 });
      continue;
    }
    forEmbedding.push([key, v]);
  }

  if (embed && forEmbedding.length) {
    log(`embedding ${forEmbedding.length} names and ${esco.length} ESCO skills`);
    const escoVecs = await unitVectors(embed, esco.map(escoText), vectorCache);
    const known = [...byKey.values()];
    const knownVecs = await unitVectors(embed, known.map((s) => s.name), vectorCache);
    const nameVecs = await unitVectors(embed, forEmbedding.map(([, v]) => v.example), vectorCache);
    // Closest known skill and closest ESCO skill for every name at once (worker threads). Skills
    // founded during this pass are checked below, so a later variant still merges into them: the
    // result equals one loop over the growing list (ties keep the earlier skill).
    const nearKnown = await nearestAll(nameVecs, knownVecs, threads);
    const nearEsco = await nearestAll(nameVecs, escoVecs, threads);
    const founded = [], foundedVecs = [];
    for (let i = 0; i < forEmbedding.length; i++) {
      if (i % 500 === 499) await new Promise(setImmediate);
      const [key, v] = forEmbedding[i];
      let near = { skill: nearKnown.at[i] >= 0 ? known[nearKnown.at[i]] : null, sim: nearKnown.sim[i] };
      const f = nearest(nameVecs[i], foundedVecs);
      if (f.at >= 0 && (!near.skill || f.sim > near.sim)) near = { skill: founded[f.at], sim: f.sim };
      if (near.skill && near.sim >= mergeSim) {
        totals.merged++;
        if (totals.samples.merged.length < 20) totals.samples.merged.push(`${v.example} -> ${near.skill.name} (${near.sim.toFixed(2)})`);
        nameRows.set(key, { ...v, skill: near.skill, method: 'embedding', similarity: near.sim });
        continue;
      }
      const e = { at: nearEsco.at[i], sim: nearEsco.sim[i] };
      const linked = e.at >= 0 && e.sim >= escoSim ? esco[e.at] : null;
      if ((v.total ?? v.seen) < minSeen && !(linked && byEsco.get(linked.id))) {
        totals.rare++;
        nameRows.set(key, { ...v, skill: null, method: null });
        continue;
      }
      // A name close to an ESCO skill another of our skills already links to joins that skill.
      const s = (linked && byEsco.get(linked.id)) || createSkill(v.example, key, linked ? linked.id : null, linked ? e.sim : null, v.seen);
      if (s.isNew && s.name_key === key) { totals.created++; founded.push(s); foundedVecs.push(nameVecs[i]); }
      else totals.merged++;
      if (linked) { totals.escoLinked++; if (totals.samples.linked.length < 20) totals.samples.linked.push(`${v.example} -> ${linked.label} (${e.sim.toFixed(2)})`); }
      nameRows.set(key, { ...v, skill: s, method: 'embedding', similarity: linked ? e.sim : null });
    }
  } else {
    // No embeddings: variants cannot be merged by meaning, but a name seen often enough is still
    // a skill of its own (merges can follow when embeddings are available).
    for (const [key, v] of forEmbedding) {
      if ((v.total ?? v.seen) < minSeen) { totals.rare++; nameRows.set(key, { ...v, skill: null, method: null }); continue; }
      const s = byKey.get(key) || createSkill(v.example, key, null, null, v.seen);
      if (s.isNew && s.name_key === key) totals.created++;
      nameRows.set(key, { ...v, skill: s, method: 'exact', similarity: null });
    }
  }

  // Occupations: exact ESCO label, else embedding.
  const occRows = new Map();
  const occPending = [];
  for (const [key, v] of names.occupations) {
    if (occResolved.has(key)) { occRows.set(key, { ...v, occupationId: occResolved.get(key), method: null }); continue; }
    const uri = occLabelIdx.index.get(key);
    if (uri) { totals.occLabel++; occRows.set(key, { ...v, occupationId: occIdByUri.get(uri), method: 'esco_label', similarity: 1 }); continue; }
    if (!embed) { totals.occUnresolved++; occRows.set(key, { ...v, occupationId: null, method: null }); continue; }
    occPending.push([key, v]);
  }
  if (embed && occPending.length) {
    const occVecs = await unitVectors(embed, escoOcc.map(escoText), vectorCache);
    const vecs = await unitVectors(embed, occPending.map(([, v]) => v.example), vectorCache);
    const near = await nearestAll(vecs, occVecs, threads);
    occPending.forEach(([key, v], i) => {
      const e = { at: near.at[i], sim: near.sim[i] };
      if (e.at >= 0 && e.sim >= occSim) { totals.occEmbedding++; occRows.set(key, { ...v, occupationId: escoOcc[e.at].id, method: 'embedding', similarity: e.sim }); }
      else { totals.occUnresolved++; occRows.set(key, { ...v, occupationId: null, method: null }); }
    });
  }

  totals.newSkills = newSkills.length;
  if (!apply) return totals;

  // Write: new skills first (real ids), then every name row with its count.
  for (let i = 0; i < newSkills.length; i += 1000) {
    const part = newSkills.slice(i, i + 1000);
    const { rows } = await q(`INSERT INTO skills (name, name_key, esco_skill_id, esco_similarity, jobs_seen)
      SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::real[], $5::int[])
      ON CONFLICT (name_key) DO UPDATE SET jobs_seen = ${incremental ? 'skills.jobs_seen + ' : ''}EXCLUDED.jobs_seen RETURNING id, name_key`,
    [part.map((s) => s.name), part.map((s) => s.name_key), part.map((s) => s.esco_skill_id), part.map((s) => s.esco_similarity), part.map((s) => s.jobs_seen)]);
    const idOf = new Map(rows.map((r) => [r.name_key, r.id]));
    for (const s of part) s.id = idOf.get(s.name_key);
  }
  const rows = [...nameRows.entries()];
  for (let i = 0; i < rows.length; i += 2000) {
    const part = rows.slice(i, i + 2000);
    await q(`INSERT INTO skill_names (name_key, example, skill_id, method, similarity, seen)
      SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::real[], $6::int[])
      ON CONFLICT (name_key) DO UPDATE SET seen = ${incremental ? 'skill_names.seen + ' : ''}EXCLUDED.seen, example = EXCLUDED.example, updated_at = now(),
        skill_id = COALESCE(skill_names.skill_id, EXCLUDED.skill_id), method = COALESCE(skill_names.method, EXCLUDED.method),
        similarity = COALESCE(skill_names.similarity, EXCLUDED.similarity)`,
    [part.map(([k]) => k), part.map(([, v]) => v.example), part.map(([, v]) => v.skillId ?? v.skill?.id ?? null),
      part.map(([, v]) => v.method ?? null), part.map(([, v]) => v.similarity ?? null), part.map(([, v]) => v.seen)]);
  }
  const occ = [...occRows.entries()];
  for (let i = 0; i < occ.length; i += 2000) {
    const part = occ.slice(i, i + 2000);
    await q(`INSERT INTO occupation_names (name_key, example, occupation_id, method, seen)
      SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::int[])
      ON CONFLICT (name_key) DO UPDATE SET seen = ${incremental ? 'occupation_names.seen + ' : ''}EXCLUDED.seen, example = EXCLUDED.example, updated_at = now(),
        occupation_id = COALESCE(occupation_names.occupation_id, EXCLUDED.occupation_id),
        method = COALESCE(occupation_names.method, EXCLUDED.method)`,
    [part.map(([k]) => k), part.map(([, v]) => v.example), part.map(([, v]) => v.occupationId ?? null), part.map(([, v]) => v.method ?? null), part.map(([, v]) => v.seen)]);
  }
  totals.applied = true;
  return totals;
}

module.exports = { buildVocabulary, collectNames };
