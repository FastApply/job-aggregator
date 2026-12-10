#!/usr/bin/env node
'use strict';
/**
 * Enrichment backfill, driven by a job export (scripts/export-live-jobs.js), so the 6M-job pass
 * needs no long reads of production.
 *
 *   node scripts/enrich-jobs.js batch-files --export FILE.jsonl.gz [--out DIR] [--model qwen-flash]
 *        [--confirmed-days 3] [--min-chars 300] [--per-file 50000] [--limit N] [--skip-known]
 *     Choose the jobs worth enriching and write OpenAI-format batch request files for Alibaba
 *     Model Studio (50,000 requests per file, its limit), newest first, one request per distinct
 *     description. Writes DIR/requests-0001.jsonl ... and DIR/manifest.json.
 *
 *   node scripts/enrich-jobs.js ingest --export FILE.jsonl.gz --results RESULTS.jsonl [--model M] [--apply]
 *     Validate a batch output file (src/enrich/llm-extract.js parseExtraction, against the same
 *     text that was sent) and store one row per description in description_enrichments.
 *     Dry run unless --apply; prints a summary either way.
 *
 *   node scripts/enrich-jobs.js realtime --export FILE.jsonl.gz --limit N --budget USD [--model M] [--apply]
 *     The same selection, sent one by one through src/llm/client.js (LLM_PROVIDER). For small
 *     runs and for testing the pipeline end to end; results go to DIR/realtime-results.jsonl in
 *     batch output format, so `ingest` stores them.
 *
 * Selection (the cost rules from the 2026-12-10 measurements):
 * - confirmed live recently: last_seen_at within --confirmed-days of the export's newest
 *   last_seen_at (77% of live jobs were re-seen within 3 days; the rest are likely gone);
 * - a description of at least --min-chars characters;
 * - one request per distinct description (sha1 of the cleaned text; ~19% of jobs share one);
 *   the representative job is the first in export order, and `ingest` uses the same one;
 * - newest first by first_seen_at, so a budget cut keeps the jobs people are most likely to see;
 * - --skip-known: leave out descriptions already in description_enrichments (needs DATABASE_URL).
 *
 * Nothing here writes to jobs; applying stored results to jobs is a separate, paced step.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { buildMessages, parseExtraction, capText, PROMPT_VERSION } = require('../src/enrich/llm-extract');
const { modelInfo } = require('../src/llm/prices');

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const DAY = 86400000;

async function* readExport(file) {
  const input = fs.createReadStream(file).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) if (line) yield JSON.parse(line);
}

/** Pass 1: which descriptions to enrich, newest first. Returns [{ sha1, jobId, firstSeen }]. */
async function selectDescriptions(rows, { confirmedDays = 3, minChars = 300, known = new Set(), limit = Infinity } = {}) {
  const all = [];
  let newest = 0;
  for await (const r of rows) {
    const seen = Date.parse(r.last_seen_at) || 0;
    if (seen > newest) newest = seen;
    if (!r.description_sha1 || (r.description || '').length < minChars) continue;
    all.push({ sha1: r.description_sha1, jobId: r.id, firstSeen: Date.parse(r.first_seen_at) || 0, seen });
  }
  const cutoff = newest - confirmedDays * DAY;
  const bySha = new Map();
  const stats = { rows: all.length, stale: 0, duplicate: 0, known: 0 };
  for (const x of all) {                 // export order: the first job with a text represents it
    if (x.seen < cutoff) { stats.stale++; continue; }
    if (known.has(x.sha1)) { stats.known++; continue; }
    const cur = bySha.get(x.sha1);
    if (cur) { stats.duplicate++; if (x.firstSeen > cur.firstSeen) cur.firstSeen = x.firstSeen; continue; }
    bySha.set(x.sha1, { sha1: x.sha1, jobId: x.jobId, firstSeen: x.firstSeen });
  }
  const chosen = [...bySha.values()].sort((a, b) => b.firstSeen - a.firstSeen || a.jobId - b.jobId).slice(0, limit);
  return { chosen, stats: { ...stats, distinct: bySha.size, chosen: chosen.length, newestSeen: new Date(newest).toISOString() } };
}

/** One batch request line (Alibaba Model Studio, OpenAI-compatible batch format). */
function batchLine(job, { model = 'qwen-flash', maxTokens = 900 } = {}) {
  return JSON.stringify({
    custom_id: job.description_sha1,
    method: 'POST',
    url: '/v1/chat/completions',
    body: {
      model: modelInfo('alibaba', model).id,
      messages: buildMessages(job, capText(job.description)),
      max_tokens: maxTokens,
      temperature: 0,
      enable_thinking: false,
      response_format: { type: 'json_object' },
    },
  });
}

/** Pass 2: stream the export again and write each chosen description's request. */
async function writeBatchFiles(rows, chosen, { outDir, perFile = 50000, model }) {
  fs.mkdirSync(outDir, { recursive: true });
  const fileOf = new Map(chosen.map((c, i) => [c.sha1, { file: Math.floor(i / perFile), jobId: c.jobId }]));
  const nFiles = Math.ceil(chosen.length / perFile);
  const names = Array.from({ length: nFiles }, (_, i) => path.join(outDir, `requests-${String(i + 1).padStart(4, '0')}.jsonl`));
  const streams = names.map((n) => fs.createWriteStream(n));
  const counts = new Array(nFiles).fill(0);
  const written = new Set();
  for await (const r of rows) {
    const f = fileOf.get(r.description_sha1);
    if (!f || f.jobId !== r.id || written.has(r.description_sha1)) continue;
    written.add(r.description_sha1);
    if (!streams[f.file].write(batchLine(r, { model }) + '\n')) await new Promise((ok) => streams[f.file].once('drain', ok));
    counts[f.file]++;
  }
  await Promise.all(streams.map((s) => new Promise((ok) => s.end(ok))));
  return names.map((n, i) => ({ file: n, requests: counts[i] }));
}

/** Validate batch output lines against the texts that were sent. Returns { rows, stats }. */
function ingestResults(resultLines, jobsBySha, { model, promptVersion = PROMPT_VERSION } = {}) {
  const rows = [];
  const stats = { lines: 0, ok: 0, httpErrors: 0, unknown: 0, unparsed: 0, issues: {} };
  for (const line of resultLines) {
    if (!line.trim()) continue;
    stats.lines++;
    const r = JSON.parse(line);
    const job = jobsBySha.get(r.custom_id);
    if (!job) { stats.unknown++; continue; }
    const status = r.response?.status_code;
    const body = r.response?.body;
    if (r.error || status !== 200 || !body) { stats.httpErrors++; continue; }
    const content = body.choices?.[0]?.message?.content;
    const text = capText(job.description);
    const { fields, issues } = parseExtraction(content, `${job.title || ''} ${job.location || ''} ${text}`);
    for (const i of issues) stats.issues[i] = (stats.issues[i] || 0) + 1;
    if (!fields) { stats.unparsed++; continue; }
    stats.ok++;
    rows.push({ sha1: r.custom_id, model: body.model || model, promptVersion, fields, issues, usage: body.usage || null });
  }
  return { rows, stats };
}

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

async function jobsForShas(file, shas) {
  const out = new Map();
  for await (const r of readExport(file)) {
    if (shas.has(r.description_sha1) && !out.has(r.description_sha1)) out.set(r.description_sha1, r);
    if (out.size === shas.size) break;
  }
  return out;
}

async function knownShas() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try { return new Set((await pool.query('SELECT description_sha1 FROM description_enrichments')).rows.map((r) => r.description_sha1)); }
  finally { await pool.end(); }
}

async function main() {
  const cmd = process.argv[2];
  const exportFile = arg('export');
  if (!exportFile) throw new Error('--export FILE is required');
  const outDir = arg('out', path.join(os.homedir(), 'agg-logs', 'enrich'));
  const model = arg('model', cmd === 'realtime' ? 'qwen4-35b-a3b' : 'qwen-flash');
  const opts = { confirmedDays: Number(arg('confirmed-days', 3)), minChars: Number(arg('min-chars', 300)), limit: Number(arg('limit', Infinity)) };

  if (cmd === 'batch-files' || cmd === 'realtime') {
    const known = process.argv.includes('--skip-known') ? await knownShas() : new Set();
    const { chosen, stats } = await selectDescriptions(readExport(exportFile), { ...opts, known });
    console.log('selection:', JSON.stringify(stats));
    if (cmd === 'batch-files') {
      const files = await writeBatchFiles(readExport(exportFile), chosen, { outDir, perFile: Number(arg('per-file', 50000)), model });
      fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ export: exportFile, model, promptVersion: PROMPT_VERSION, createdAt: new Date().toISOString(), selection: stats, files }, null, 2));
      console.log(`wrote ${files.length} request files to ${outDir}`);
      return;
    }
    // realtime: same requests, sent through the client, saved in batch output format.
    const { createLlmClient, LlmBudgetError } = require('../src/llm/client');
    const llm = createLlmClient({ budgetUsd: Number(arg('budget', 1)) });
    const jobs = await jobsForShas(exportFile, new Set(chosen.map((c) => c.sha1)));
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, 'realtime-results.jsonl');
    let i = 0, stop = null;
    const worker = async () => {
      while (!stop && i < chosen.length) {
        const job = jobs.get(chosen[i++].sha1);
        try {
          const { content, usage } = await llm.chat({ model, messages: buildMessages(job, capText(job.description)), json: true, maxTokens: 900 });
          fs.appendFileSync(outFile, JSON.stringify({ custom_id: job.description_sha1, response: { status_code: 200, body: { model, choices: [{ message: { content } }], usage } }, error: null }) + '\n');
        } catch (err) {
          if (err instanceof LlmBudgetError) { stop = err; return; }
          fs.appendFileSync(outFile, JSON.stringify({ custom_id: job.description_sha1, response: null, error: { message: err.message } }) + '\n');
        }
      }
    };
    await Promise.all(Array.from({ length: Number(arg('concurrency', 8)) }, worker));
    console.log(`realtime: ${llm.totals.calls} calls, $${llm.totals.costUsd.toFixed(4)} -> ${outFile}${stop ? ' (stopped at budget)' : ''}`);
    return;
  }

  if (cmd === 'ingest') {
    const resultsFile = arg('results');
    const lines = fs.readFileSync(resultsFile, 'utf8').split('\n');
    const shas = new Set(lines.filter(Boolean).map((l) => JSON.parse(l).custom_id));
    const jobs = await jobsForShas(exportFile, shas);
    const { rows, stats } = ingestResults(lines, jobs, { model });
    console.log('ingest:', JSON.stringify(stats));
    if (!process.argv.includes('--apply')) { console.log('dry run; pass --apply to store in description_enrichments'); return; }
    const { Pool } = require('pg');
    const { costUsd } = require('../src/llm/prices');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true });
    const provider = process.env.LLM_PROVIDER || 'alibaba';
    try {
      await storeEnrichments((s, p) => pool.query(s, p), rows, {
        costOf: (r) => (typeof r.usage?.cost === 'number' ? r.usage.cost
          : r.usage ? costUsd(model, r.usage, { provider, batch: cmd === 'ingest' && provider === 'alibaba' }) : null),
      });
      console.log(`stored ${rows.length} enrichments`);
    } finally { await pool.end(); }
    return;
  }
  throw new Error('usage: enrich-jobs.js batch-files|ingest|realtime --export FILE ...');
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

module.exports = { selectDescriptions, batchLine, writeBatchFiles, ingestResults, storeEnrichments };
