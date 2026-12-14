'use strict';
/**
 * Phase 2.5: the employer behind each board, for API responses.
 *
 * The search index and the jobs table carry the board's own name, domain and logo. The employer
 * (migrations/0017, 0020) has the cleaned display name, the real website and a logo from the
 * board pages. Rather than re-index six million documents to carry those fields, responses are
 * hydrated at read time: one primary-key lookup for the boards on the page, as descriptions are.
 *
 * Never fails a response: on any error (a local SQLite run has no employers table, a slow
 * database) the rows keep their board fields and the API answers as it did before 2.5.
 */
const { queryWithTimeout, isPostgres } = require('../connection');
const logger = require('../../logger');

const TIMEOUT_MS = 2000;

// Company facts (migrations/0029, src/utils/company-facts.js). Read out of to_jsonb(e) rather than
// as columns, so this query works before the migration is applied (they come back null) instead
// of failing and dropping every employer field from the response.
const FACTS = ['size_bucket', 'headcount', 'industry', 'h1b_sponsor', 'funding_stage', 'funding_total_usd'];

/** company ids -> Map(company_id -> { employer_id, name, domain, logo_url, facts: {...} }). */
async function employersForCompanies(companyIds) {
  const ids = [...new Set(companyIds.filter((id) => id != null).map(Number))].filter(Number.isFinite);
  if (!ids.length || !isPostgres) return new Map();
  try {
    const { rows } = await queryWithTimeout(
      `SELECT c.id AS company_id, e.id AS employer_id, e.display_name, e.domain, e.logo_url,
              jsonb_build_object(${FACTS.map((f) => `'${f}', to_jsonb(e) -> '${f}'`).join(', ')}) AS facts
         FROM companies c JOIN employers e ON e.id = c.employer_id
        WHERE c.id = ANY(?::int[])`, [ids], TIMEOUT_MS);
    return new Map(rows.map((r) => [Number(r.company_id),
      { employer_id: r.employer_id, name: r.display_name || null, domain: r.domain || null, logo_url: r.logo_url || null,
        facts: Object.fromEntries(FACTS.map((f) => [f, r.facts?.[f] ?? null])) }]));
  } catch (e) {
    logger.warn({ err: e.message, boards: ids.length }, 'employer lookup failed; answering with board fields');
    return new Map();
  }
}

/**
 * Add employer_id / employer_name / employer_domain / employer_logo_url / employer_facts to rows that carry a
 * company id (in `idKey`). Mutates and returns rows. formatJob reads these fields.
 */
async function withEmployers(rows, { idKey = 'company_id' } = {}) {
  if (!rows || !rows.length) return rows;
  const by = await employersForCompanies(rows.map((r) => r[idKey]));
  for (const r of rows) {
    const e = by.get(Number(r[idKey]));
    if (!e) continue;
    r.employer_id = e.employer_id;
    r.employer_name = e.name;
    r.employer_domain = e.domain;
    r.employer_logo_url = e.logo_url;
    r.employer_facts = e.facts || null;
  }
  return rows;
}

module.exports = { employersForCompanies, withEmployers, FACTS };
