#!/usr/bin/env node
'use strict';
/**
 * Ingest per-job enrichment files (one JSON object per line: { id: <jobs.id>, ...extract-v2 fields })
 * produced outside this pipeline, e.g. a backfill run elsewhere, and apply them like our own results.
 *
 *   DATABASE_URL=... node scripts/ingest-job-enrichments.js FILE.jsonl[.gz] [FILE ...] [--model LABEL] [--apply]
 *        [--max-outbox 40000] [--no-embed]
 *
 * For each batch of records:
 *   - reads the job's current text; records whose job is gone or has no text are skipped;
 *   - validates the record exactly as our own LLM answers (src/enrich/llm-extract.js
 *     parseExtraction): salary and visa "yes" must quote text that is in the posting, every field
 *     checked on its own, soft traits dropped from skills;
 *   - keys it by the text's hash (src/enrich/description-hash.js); jobs sharing a text share one
 *     result, the first valid record for a text wins;
 *   - with --apply, stores description_enrichments (model = --model, default "external") and
 *     records description_sha1 on jobs that lack it.
 * Then, with --apply: the new skill and occupation names join the vocabulary (incremental
 * build-skills; embeddings via OPENROUTER_API_KEY when set, cached) and the results are written to
 * every live job with those texts (apply-enrichments, paced on the search outbox).
 *
 * Dry run by default: reports what would be stored and why records were dropped. Re-runnable: a
 * text already stored is replaced by the newer record; jobs already carrying it are skipped.
 */
const { Pool } = require('pg');
const { parseExtraction, postingText, PROMPT_VERSION } = require('../src/enrich/llm-extract');
const { descriptionSha1 } = require('../src/enrich/description-hash');
const { storeEnrichments } = require('../src/enrich/enrichment-store');
const { readJsonl } = require('../src/utils/jsonl');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BATCH = 2000;

async function ingestBatch(q, recs, { model, apply, seen, totals }) {
  const ids = [...new Set(recs.map((r) => Number(r.id)).filter(Number.isFinite))];
  const { rows } = await q(`SELECT id, title, location, description, description_sha1, removed_at IS NULL AS live
                              FROM jobs WHERE id = ANY($1::bigint[])`, [ids]);
  const jobs = new Map(rows.map((r) => [Number(r.id), r]));
  const store = [], seed = [];
  for (const rec of recs) {
    totals.records++;
    const j = jobs.get(Number(rec.id));
    if (!j) { totals.noJob++; continue; }
    if (!j.live) { totals.removed++; continue; }
    if (!j.description) { totals.noText++; continue; }
    const sha = descriptionSha1(j.description);
    if (!j.description_sha1) seed.push([j.id, sha]);
    if (seen.has(sha)) { totals.sharedText++; continue; }
    const { id, ...answer } = rec;
    const { fields, issues } = parseExtraction(JSON.stringify(answer), `${j.title || ''} ${j.location || ''} ${postingText(j)}`);
    for (const i of issues) totals.issues[i] = (totals.issues[i] || 0) + 1;
    if (!fields) { totals.unparsed++; continue; }
    seen.add(sha);
    store.push({ sha1: sha, model, promptVersion: PROMPT_VERSION, fields, issues });
  }
  totals.texts += store.length;
  if (!apply) return [];
  await storeEnrichments(q, store, { costOf: () => null });
  if (seed.length) {
    const r = await q(`UPDATE jobs j SET description_sha1 = v.sha FROM unnest($1::bigint[], $2::text[]) AS v(id, sha)
                        WHERE j.id = v.id AND j.description_sha1 IS NULL`, [seed.map((s) => s[0]), seed.map((s) => s[1])]);
    totals.hashesSeeded += r.rowCount;
  }
  return store.map((s) => s.sha1);
}

async function main() {
  const files = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !(all[i - 1] || '').match(/^--(model|max-outbox)$/));
  if (!files.length) throw new Error('usage: ingest-job-enrichments.js FILE [FILE ...] [--model LABEL] [--apply]');
  const apply = process.argv.includes('--apply');
  const model = arg('model', 'external');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, keepAlive: true, statement_timeout: 0 });
  const q = (s, p) => pool.query(s, p);
  const totals = { records: 0, noJob: 0, removed: 0, noText: 0, sharedText: 0, unparsed: 0, texts: 0, hashesSeeded: 0, issues: {} };
  const seen = new Set();
  const shas = [];
  try {
    for (const file of files) {
      let batch = [];
      for await (const rec of readJsonl(file)) {
        batch.push(rec);
        if (batch.length >= BATCH) { shas.push(...await ingestBatch(q, batch, { model, apply, seen, totals })); batch = []; }
      }
      if (batch.length) shas.push(...await ingestBatch(q, batch, { model, apply, seen, totals }));
      console.log(`${file}: ${JSON.stringify(totals)}`);
    }
    if (!apply) { console.log('dry run; pass --apply to store and apply'); return; }
    let embed = null;
    if (!process.argv.includes('--no-embed') && process.env.OPENROUTER_API_KEY) {
      const { createLlmClient } = require('../src/llm/client');
      const { cachedEmbed } = require('../src/llm/embed-cache');
      embed = cachedEmbed(q, createLlmClient({ provider: 'openrouter', budgetUsd: 1 }));
    }
    const vocab = await require('../src/enrich/build-skills').buildVocabulary(q, { embed, apply: true, shas });
    delete vocab.samples;
    console.log('vocabulary:', JSON.stringify(vocab));
    const applied = await require('../src/tasks/apply-enrichments').applyEnrichments(q, {
      apply: true, shas, maxOutbox: Number(arg('max-outbox', 40000)), log: console.log });
    console.log('applied:', JSON.stringify(applied));
  } finally { await pool.end(); }
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

module.exports = { ingestBatch };
