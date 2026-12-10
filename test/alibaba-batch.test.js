'use strict';
// Batch client and runner (src/llm/batch.js, scripts/alibaba-batch.js) against a fake
// OpenAI-compatible Batch API.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBatchClient } = require('../src/llm/batch');
const { submit, collect, loadState } = require('../scripts/alibaba-batch');

function fakeApi() {
  const files = new Map(), batches = new Map();
  let n = 0;
  const calls = [];
  const json = (b) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init) => {
    const u = new URL(url); const p = u.pathname.replace(/^.*\/v1/, '');
    calls.push(`${init.method} ${p}`);
    assert.equal(init.headers.Authorization, 'Bearer k');
    if (init.method === 'POST' && p === '/files') {
      assert.equal(init.body.get('purpose'), 'batch');
      const id = `file-${++n}`; files.set(id, await init.body.get('file').text()); return json({ id });
    }
    if (init.method === 'POST' && p === '/batches') {
      const b = JSON.parse(init.body);
      assert.equal(b.endpoint, '/v1/chat/completions');
      const id = `batch-${++n}`; batches.set(id, { id, status: 'validating', input: b.input_file_id }); return json(batches.get(id));
    }
    const m = p.match(/^\/batches\/([^/]+)(\/cancel)?$/);
    if (m) { const b = batches.get(m[1]); if (m[2]) b.status = 'cancelling'; return json(b); }
    const f = p.match(/^\/files\/([^/]+)\/content$/);
    if (f) return new Response(files.get(f[1]));
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, files, batches, calls, finish(id) { const b = batches.get(id); b.status = 'completed'; b.output_file_id = `out-${id}`; files.set(b.output_file_id, '{"custom_id":"a"}\n'); b.error_file_id = `err-${id}`; files.set(b.error_file_id, '{"custom_id":"b","error":{}}\n'); } };
}

test('submit respects the active cap and resumes; collect downloads results and errors once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-'));
  for (const i of [1, 2, 3]) fs.writeFileSync(path.join(dir, `requests-000${i}.jsonl`), `{"custom_id":"r${i}"}\n`);
  const api = fakeApi();
  const client = createBatchClient({ apiKey: 'k', baseUrl: 'https://x/compatible-mode/v1', fetchImpl: api.fetchImpl });

  assert.equal(await submit(client, dir, { maxActive: 2, limit: Infinity }), 2);
  assert.equal(await submit(client, dir, { maxActive: 2, limit: Infinity }), 0, 'two still running: nothing more starts');
  const st = loadState(dir);
  assert.deepEqual(Object.keys(st).sort(), ['requests-0001.jsonl', 'requests-0002.jsonl']);
  assert.equal(api.files.get(st['requests-0001.jsonl'].fileId), '{"custom_id":"r1"}\n', 'the file content was uploaded');

  api.finish(st['requests-0001.jsonl'].batchId);
  assert.equal(await collect(client, dir), 1);
  assert.equal(fs.readFileSync(path.join(dir, 'results-0001.jsonl'), 'utf8'), '{"custom_id":"a"}\n');
  assert.ok(fs.existsSync(path.join(dir, 'errors-0001.jsonl')));
  assert.equal(await collect(client, dir), 0, 'collected once');
  assert.equal(await submit(client, dir, { maxActive: 2, limit: Infinity }), 1, 'a finished batch frees a slot');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only providers with a batch API; a key is required', () => {
  assert.throws(() => createBatchClient({ provider: 'openrouter', apiKey: 'k' }), /no batch API/);
  assert.throws(() => createBatchClient({ provider: 'alibaba', apiKey: '' }), /LLM_API_KEY/);
});
