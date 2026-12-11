'use strict';
/**
 * The daily lane of Phase 3 enrichment: new descriptions get enriched as they arrive, so the
 * one-time backfill (scripts/enrich-jobs.js) does not go stale. Each run:
 *   1. picks the newest live, verified jobs whose text has no stored enrichment (one per text);
 *   2. extracts each text with the LLM (src/enrich/llm-extract.js, validated) and stores it;
 *   3. adds the new skill and occupation names to the vocabulary (incremental build-skills);
 *   4. writes the results to every live job carrying those texts (apply-enrichments, paced).
 *
 * Spends money, so it runs only with ENRICH_NEW_JOBS=1 (scripts/render-worker.js) and stops at a
 * daily budget counted from the database (description_enrichments.cost_usd since 00:00 UTC), not
 * in memory: the worker restarts many times a day and must not reset its spend.
 */
const { extractJob, PROMPT_VERSION } = require('../enrich/llm-extract');
const { storeEnrichments } = require('../enrich/enrichment-store');
const { buildVocabulary } = require('../enrich/build-skills');
const { applyEnrichments } = require('./apply-enrichments');

/** Newest jobs whose text has no enrichment, one per text, at most `limit` texts. */
async function pickNewTexts(q, { limit = 2000, confirmedDays = 3, minChars = 300 } = {}) {
  const { rows } = await q(`
    SELECT j.id, j.description_sha1, j.title, j.location, j.description,
           coalesce(nullif(e.display_name, ''), c.company_name) AS company
      FROM jobs j
      JOIN companies c ON c.id = j.company_id
      LEFT JOIN employers e ON e.id = c.employer_id
     WHERE j.removed_at IS NULL AND j.unverified_at IS NULL AND j.enriched_at IS NULL
       AND j.description_sha1 IS NOT NULL AND length(j.description) >= $2
       AND j.last_seen_at > now() - make_interval(days => $3)
       AND NOT EXISTS (SELECT 1 FROM description_enrichments d WHERE d.description_sha1 = j.description_sha1)
     ORDER BY j.first_seen_at DESC
     LIMIT $1`, [limit * 3, minChars, confirmedDays]);
  const bySha = new Map();
  for (const r of rows) if (!bySha.has(r.description_sha1)) bySha.set(r.description_sha1, r);
  return [...bySha.values()].slice(0, limit);
}

/**
 * Stored texts that still have live jobs without their fields: copies of a known text that
 * appeared after it was enriched, jobs whose text hash was recorded later, and runs that died
 * mid-write. Written without any LLM call. Each run checks one window of stored texts (`scan`),
 * continuing from where the previous run stopped, so the check stays bounded as the store grows.
 */
let catchUpCursor = '';
async function catchUpShas(q, { scan = 250000 } = {}) {
  const { rows: [w] } = await q(`SELECT max(description_sha1) AS hi, count(*)::int AS n FROM (
      SELECT description_sha1 FROM description_enrichments WHERE description_sha1 > $1 ORDER BY description_sha1 LIMIT $2) w`,
  [catchUpCursor, scan]);
  if (!w.n) { catchUpCursor = ''; return []; }
  const { rows } = await q(`SELECT d.description_sha1 FROM description_enrichments d
     WHERE d.description_sha1 > $1 AND d.description_sha1 <= $2
       AND EXISTS (SELECT 1 FROM jobs j WHERE j.description_sha1 = d.description_sha1 AND j.removed_at IS NULL AND j.enriched_at IS NULL)`,
  [catchUpCursor, w.hi]);
  catchUpCursor = w.n < scan ? '' : w.hi;
  return rows.map((r) => r.description_sha1);
}

async function spentToday(q) {
  const { rows: [r] } = await q(`SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM description_enrichments
    WHERE enriched_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
  return r.usd;
}

async function enrichNewJobs(q, opts = {}) {
  const totals = await enrichNewTexts(q, opts);
  // Free: results already paid for, written to the live jobs that still lack them.
  const shas = await catchUpShas(q, { scan: opts.catchUpScan });
  if (shas.length) totals.catchUp = await applyEnrichments(q, { apply: true, shas, maxOutbox: opts.maxOutbox ?? 40000 });
  return totals;
}

async function enrichNewTexts(q, { llm, model, embed = null, maxTexts = 2000, dailyBudgetUsd = 20, concurrency = 8,
  maxOutbox = 40000, log = () => {} } = {}) {
  const spent = await spentToday(q);
  const totals = { spentBefore: spent, texts: 0, stored: 0, failed: 0, costUsd: 0, stoppedAtBudget: false };
  if (spent >= dailyBudgetUsd) { totals.stoppedAtBudget = true; return totals; }
  const jobs = await pickNewTexts(q, { limit: maxTexts });
  totals.texts = jobs.length;
  const rows = [];
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) {
      if (spent + totals.costUsd >= dailyBudgetUsd) { totals.stoppedAtBudget = true; return; }
      const job = jobs[i++];
      try {
        const r = await extractJob(llm, { ...job, company_name: job.company }, { model });
        totals.costUsd += r.costUsd || 0;
        if (r.fields) rows.push({ sha1: job.description_sha1, model, promptVersion: PROMPT_VERSION, fields: r.fields, issues: r.issues, cost: r.costUsd ?? null });
      } catch (err) {
        totals.failed++;
        log(`extract failed for job ${job.id}: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (!rows.length) return totals;
  await storeEnrichments(q, rows, { costOf: (r) => r.cost });
  totals.stored = rows.length;
  const shas = rows.map((r) => r.sha1);
  totals.vocabulary = await buildVocabulary(q, { embed, apply: true, shas });
  delete totals.vocabulary.samples;
  totals.applied = await applyEnrichments(q, { apply: true, shas, maxOutbox });
  return totals;
}

module.exports = { enrichNewJobs, pickNewTexts, spentToday, catchUpShas };
