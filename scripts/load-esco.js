#!/usr/bin/env node
'use strict';
/**
 * Load the ESCO vocabulary (scripts/fetch-esco.js output) into esco_skills / esco_occupations
 * (migrations/0022).
 *
 *   DATABASE_URL=... node scripts/load-esco.js [--file ~/agg-logs/esco/esco-v1.2.1.json] [--apply]
 *
 * Dry run by default: prints what would change. Re-runnable: rows are upserted by ESCO uri, so
 * ids stay stable across reloads and a newer ESCO release updates labels in place. Occupation
 * essential/optional skills are stored as esco_skills ids.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const BATCH = 500;

async function loadEsco(q, data, { apply = false, log = () => {} } = {}) {
  const version = data.version;
  const { rows: [before] } = await q('SELECT (SELECT count(*)::int FROM esco_skills) AS skills, (SELECT count(*)::int FROM esco_occupations) AS occupations');
  const totals = { version, skills: data.skills.length, occupations: data.occupations.length, before, applied: false };
  if (!apply) return totals;

  for (let i = 0; i < data.skills.length; i += BATCH) {
    const part = data.skills.slice(i, i + BATCH);
    await q(`
      INSERT INTO esco_skills (uri, label, skill_type, reuse_level, labels, alt_labels, esco_version)
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[], $7::text[])
      ON CONFLICT (uri) DO UPDATE SET label = EXCLUDED.label, skill_type = EXCLUDED.skill_type,
        reuse_level = EXCLUDED.reuse_level, labels = EXCLUDED.labels, alt_labels = EXCLUDED.alt_labels,
        esco_version = EXCLUDED.esco_version`,
    [part.map((s) => s.uri), part.map((s) => s.label), part.map((s) => s.type || null), part.map((s) => s.reuse || null),
      part.map((s) => JSON.stringify(s.labels || {})), part.map((s) => JSON.stringify(s.alt || {})), part.map(() => version)]);
    log(`skills ${Math.min(i + BATCH, data.skills.length)}/${data.skills.length}`);
  }

  const { rows } = await q('SELECT id, uri FROM esco_skills');
  const idOf = new Map(rows.map((r) => [r.uri, r.id]));
  const ids = (uris) => (uris || []).map((u) => idOf.get(u)).filter(Boolean);

  for (let i = 0; i < data.occupations.length; i += BATCH) {
    const part = data.occupations.slice(i, i + BATCH);
    await q(`
      INSERT INTO esco_occupations (uri, label, code, isco08, labels, alt_labels, essential_skill_ids, optional_skill_ids, esco_version)
      SELECT uri, label, code, isco08, labels, alt_labels,
             ARRAY(SELECT jsonb_array_elements_text(ess)::int), ARRAY(SELECT jsonb_array_elements_text(opt)::int), v
        FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[], $7::jsonb[], $8::jsonb[], $9::text[])
             AS t(uri, label, code, isco08, labels, alt_labels, ess, opt, v)
      ON CONFLICT (uri) DO UPDATE SET label = EXCLUDED.label, code = EXCLUDED.code, isco08 = EXCLUDED.isco08,
        labels = EXCLUDED.labels, alt_labels = EXCLUDED.alt_labels, essential_skill_ids = EXCLUDED.essential_skill_ids,
        optional_skill_ids = EXCLUDED.optional_skill_ids, esco_version = EXCLUDED.esco_version`,
    [part.map((o) => o.uri), part.map((o) => o.label), part.map((o) => o.code || null), part.map((o) => o.isco08 || null),
      part.map((o) => JSON.stringify(o.labels || {})), part.map((o) => JSON.stringify(o.alt || {})),
      part.map((o) => JSON.stringify(ids(o.essential))), part.map((o) => JSON.stringify(ids(o.optional))), part.map(() => version)]);
    log(`occupations ${Math.min(i + BATCH, data.occupations.length)}/${data.occupations.length}`);
  }
  totals.applied = true;
  return totals;
}

async function main() {
  const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
  const file = arg('file', path.join(os.homedir(), 'agg-logs', 'esco', 'esco-v1.2.1.json'));
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true });
  try {
    const t = await loadEsco((s, p) => pool.query(s, p), data, { apply: process.argv.includes('--apply'), log: console.log });
    console.log(JSON.stringify(t));
    if (!t.applied) console.log('dry run; pass --apply to write');
  } finally { await pool.end(); }
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

module.exports = { loadEsco };
