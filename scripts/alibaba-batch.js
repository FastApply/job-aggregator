#!/usr/bin/env node
'use strict';
/**
 * Run a directory of batch request files (scripts/enrich-jobs.js batch-files) through Alibaba
 * Model Studio's Batch API, tracking every file in DIR/batches.json so the run can be stopped and
 * resumed at any point.
 *
 *   LLM_API_KEY=... node scripts/alibaba-batch.js submit DIR [--max-active 5] [--limit N]
 *   LLM_API_KEY=... node scripts/alibaba-batch.js status DIR
 *   LLM_API_KEY=... node scripts/alibaba-batch.js collect DIR     # download finished results
 *   LLM_API_KEY=... node scripts/alibaba-batch.js cancel DIR      # cancel everything still running
 *
 * submit uploads and starts files not yet submitted, keeping at most --max-active batches running
 * at once (an account may cap concurrent batches). This step spends money: batch bills at 50% of
 * the real-time price. collect writes DIR/results-NNNN.jsonl (and errors-NNNN.jsonl), which
 * `enrich-jobs.js ingest` stores.
 */
const fs = require('fs');
const path = require('path');
const { createBatchClient } = require('../src/llm/batch');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

function loadState(dir) {
  const f = path.join(dir, 'batches.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
}
function saveState(dir, state) { fs.writeFileSync(path.join(dir, 'batches.json'), JSON.stringify(state, null, 2)); }
const requestFiles = (dir) => fs.readdirSync(dir).filter((f) => /^requests-\d+\.jsonl$/.test(f)).sort();

async function refresh(client, state) {
  for (const s of Object.values(state)) {
    if (!s.batchId || client.isFinal({ status: s.status })) continue;
    const b = await client.getBatch(s.batchId);
    Object.assign(s, { status: b.status, outputFileId: b.output_file_id || null, errorFileId: b.error_file_id || null,
      counts: b.request_counts || null, checkedAt: new Date().toISOString() });
  }
}

async function submit(client, dir, { maxActive, limit }) {
  const state = loadState(dir);
  await refresh(client, state);
  let started = 0;
  for (const f of requestFiles(dir)) {
    if (state[f]?.batchId) continue;
    const active = Object.values(state).filter((s) => s.batchId && !client.isFinal({ status: s.status })).length;
    if (active >= maxActive || started >= limit) break;
    const file = await client.uploadFile(path.join(dir, f));
    const batch = await client.createBatch(file.id, { metadata: { source: 'job-enrichment', file: f } });
    state[f] = { fileId: file.id, batchId: batch.id, status: batch.status, submittedAt: new Date().toISOString() };
    saveState(dir, state);
    started++;
    console.log(`${f}: batch ${batch.id} ${batch.status}`);
  }
  saveState(dir, state);
  return started;
}

async function collect(client, dir) {
  const state = loadState(dir);
  await refresh(client, state);
  let got = 0;
  for (const [f, s] of Object.entries(state)) {
    if (s.status !== 'completed' || s.collected) continue;
    const n = f.match(/(\d+)/)[1];
    if (s.outputFileId) await client.downloadFile(s.outputFileId, path.join(dir, `results-${n}.jsonl`));
    if (s.errorFileId) await client.downloadFile(s.errorFileId, path.join(dir, `errors-${n}.jsonl`));
    s.collected = new Date().toISOString();
    got++;
    console.log(`${f}: collected`);
  }
  saveState(dir, state);
  return got;
}

function summary(state) {
  const by = {};
  for (const s of Object.values(state)) by[s.status] = (by[s.status] || 0) + 1;
  return by;
}

async function main() {
  const [cmd, dir] = process.argv.slice(2);
  if (!cmd || !dir) throw new Error('usage: alibaba-batch.js submit|status|collect|cancel DIR');
  const client = createBatchClient();
  if (cmd === 'submit') {
    const n = await submit(client, dir, { maxActive: Number(arg('max-active', 5)), limit: Number(arg('limit', Infinity)) });
    console.log(`started ${n}; files: ${JSON.stringify(summary(loadState(dir)))} of ${requestFiles(dir).length}`);
  } else if (cmd === 'status') {
    const state = loadState(dir);
    await refresh(client, state);
    saveState(dir, state);
    console.log(JSON.stringify({ files: requestFiles(dir).length, ...summary(state) }));
  } else if (cmd === 'collect') {
    console.log(`collected ${await collect(client, dir)}`);
  } else if (cmd === 'cancel') {
    const state = loadState(dir);
    await refresh(client, state);
    for (const s of Object.values(state)) {
      if (s.batchId && !client.isFinal({ status: s.status })) { await client.cancelBatch(s.batchId); s.status = 'cancelling'; }
    }
    saveState(dir, state);
    console.log(JSON.stringify(summary(state)));
  } else throw new Error(`unknown command ${cmd}`);
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

module.exports = { submit, collect, refresh, loadState };
