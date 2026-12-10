'use strict';
/**
 * OpenAI-compatible Batch API (Alibaba Cloud Model Studio): upload a JSONL file of requests, create
 * a batch, poll it, download the output and error files. Batch bills input and output at 50% of the
 * real-time price and returns within the completion window (24h minimum).
 *
 *   const b = createBatchClient();                       // LLM_API_KEY, Singapore endpoint
 *   const file = await b.uploadFile('/path/requests-0001.jsonl');
 *   const batch = await b.createBatch(file.id);           // { id, status: 'validating', ... }
 *   const done = await b.getBatch(batch.id);              // status: in_progress | completed | failed | expired | cancelled ...
 *   await b.downloadFile(done.output_file_id, '/path/results-0001.jsonl');
 *
 * Request lines come from scripts/enrich-jobs.js batch-files; the output lines feed its `ingest`.
 * OpenRouter has no batch API, so only providers listed in BATCH_PROVIDERS are accepted.
 */
const fs = require('fs');
const path = require('path');
const { PROVIDERS } = require('./prices');

const BATCH_PROVIDERS = new Set(['alibaba']);
const FINAL = new Set(['completed', 'failed', 'expired', 'cancelled']);

function createBatchClient({
  provider = process.env.LLM_PROVIDER || 'alibaba',
  apiKey = process.env[PROVIDERS[provider]?.keyEnv || 'LLM_API_KEY'],
  baseUrl = process.env.LLM_BASE_URL || PROVIDERS[provider]?.baseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = 300000,
} = {}) {
  if (!BATCH_PROVIDERS.has(provider)) throw new Error(`provider ${provider} has no batch API`);
  if (!apiKey) throw new Error(`${PROVIDERS[provider].keyEnv} is not set`);
  const auth = { Authorization: `Bearer ${apiKey}` };

  async function call(method, p, { json, body, raw = false } = {}) {
    const res = await fetchImpl(`${baseUrl}${p}`, {
      method,
      headers: json ? { ...auth, 'Content-Type': 'application/json' } : auth,
      body: json ? JSON.stringify(json) : body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`batch API ${method} ${p}: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
    return raw ? res : res.json();
  }

  return {
    async uploadFile(file) {
      const form = new FormData();
      form.append('purpose', 'batch');
      form.append('file', new Blob([fs.readFileSync(file)], { type: 'application/jsonl' }), path.basename(file));
      return call('POST', '/files', { body: form });
    },
    createBatch(inputFileId, { completionWindow = '24h', metadata } = {}) {
      return call('POST', '/batches', { json: { input_file_id: inputFileId, endpoint: '/v1/chat/completions', completion_window: completionWindow, metadata } });
    },
    getBatch(id) { return call('GET', `/batches/${encodeURIComponent(id)}`); },
    cancelBatch(id) { return call('POST', `/batches/${encodeURIComponent(id)}/cancel`); },
    async downloadFile(fileId, dest) {
      const res = await call('GET', `/files/${encodeURIComponent(fileId)}/content`, { raw: true });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      return dest;
    },
    isFinal: (batch) => FINAL.has(batch?.status),
  };
}

module.exports = { createBatchClient, BATCH_PROVIDERS, FINAL };
