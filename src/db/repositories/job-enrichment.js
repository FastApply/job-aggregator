'use strict';
/**
 * Phase 3 enrichment fields for a page of jobs, attached after the page is fetched, so the search
 * path and the Postgres path get them the same way without touching their tuned list queries.
 * One primary-key lookup per page. Skill and occupation names come from our vocabulary (skills,
 * esco_occupations); jobs not yet enriched get empty values.
 */
const { query, isPostgres } = require('../connection');
const { normalize } = require('../../enrich/skill-map');

const ENRICH_SQL = `
  SELECT j.id, j.job_function, j.years_experience_min, j.education_min, j.credentials,
         o.id AS occupation_id, o.label AS occupation_label, o.isco08 AS occupation_isco08,
         (SELECT array_agg(s.name ORDER BY s.name) FROM skills s WHERE s.id = ANY(j.skill_ids)) AS skill_names
    FROM jobs j LEFT JOIN esco_occupations o ON o.id = j.occupation_id
   WHERE j.id = ANY($1::bigint[])`;

const EMPTY = { job_function: null, years_experience_min: null, education_min: null, credentials: null,
  occupation_id: null, occupation_label: null, occupation_isco08: null, skill_names: null };

async function withEnrichment(rows) {
  if (!rows.length) return rows;
  if (!isPostgres) return rows.map((r) => ({ ...EMPTY, ...r }));
  const ids = [...new Set(rows.map((r) => r.id).filter((id) => id != null))];
  let byId = new Map();
  try {
    byId = new Map((await query(ENRICH_SQL, [ids])).rows.map((r) => [r.id, r]));
  } catch (err) {
    // A database before migrations 0022/0024 has no such columns: serve the jobs without them.
    if (!/column .* does not exist|relation .* does not exist/.test(err.message)) throw err;
  }
  return rows.map((r) => {
    const e = byId.get(r.id);
    return e ? { ...r, ...e, id: r.id } : { ...EMPTY, ...r };
  });
}

/**
 * Resolve skill names a client asked for ("MS Office") to our skills ("Microsoft Office"), through
 * the same normalised keys the vocabulary builder recorded (skill_names). Returns the canonical
 * names (what the search index stores) and ids (what jobs.skill_ids holds). Unknown names resolve
 * to nothing, so a filter on them matches no job rather than being dropped.
 */
async function resolveSkills(names) {
  const keys = [...new Set((names || []).map((n) => normalize(n)).filter(Boolean))];
  if (!keys.length || !isPostgres) return { names: [], ids: [] };
  const { rows } = await query(`
    SELECT DISTINCT s.id, s.name FROM skills s
     WHERE s.name_key = ANY($1::text[])
        OR s.id IN (SELECT skill_id FROM skill_names WHERE name_key = ANY($1::text[]) AND skill_id IS NOT NULL)`, [keys]);
  return { names: rows.map((r) => r.name), ids: rows.map((r) => r.id) };
}

module.exports = { withEnrichment, resolveSkills, ENRICH_SQL };
