'use strict';
/**
 * description_enrichments writer (migrations/0022): one validated LLM result per distinct
 * description text. Shared by the backfill (scripts/enrich-jobs.js ingest) and the daily run
 * (src/tasks/enrich-new-jobs.js). Re-storing a text replaces its result.
 */
async function storeEnrichments(q, rows, { costOf = () => null } = {}) {
  for (let i = 0; i < rows.length; i += 1000) {
    const part = rows.slice(i, i + 1000);
    await q(`
      INSERT INTO description_enrichments (description_sha1, model, prompt_version, fields, issues, cost_usd)
      SELECT sha, model, pv, fields, ARRAY(SELECT jsonb_array_elements_text(issues)), cost
        FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::jsonb[], $6::numeric[])
             AS t(sha, model, pv, fields, issues, cost)
      ON CONFLICT (description_sha1) DO UPDATE SET model = EXCLUDED.model, prompt_version = EXCLUDED.prompt_version,
        fields = EXCLUDED.fields, issues = EXCLUDED.issues, cost_usd = EXCLUDED.cost_usd, enriched_at = now()`,
    [part.map((r) => r.sha1), part.map((r) => r.model), part.map((r) => r.promptVersion), part.map((r) => JSON.stringify(r.fields)),
      part.map((r) => JSON.stringify(r.issues || [])), part.map((r) => costOf(r))]);
  }
}

module.exports = { storeEnrichments };
