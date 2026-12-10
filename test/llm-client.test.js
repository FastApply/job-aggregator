'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLlmClient, LlmBudgetError, LlmHttpError } = require('../src/llm/client');
const { costUsd } = require('../src/llm/prices');

const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const fail = (status, text = 'err') => ({ ok: false, status, json: async () => ({}), text: async () => text });
const reply = (content, usage = { prompt_tokens: 1000, completion_tokens: 100 }) => ok({ choices: [{ message: { content } }], usage });

test('chat sends thinking off, JSON mode and the bearer key; counts real usage at list price', async () => {
  const sent = [];
  const llm = createLlmClient({ apiKey: 'k', baseUrl: 'https://x/v1', fetchImpl: async (url, init) => { sent.push({ url, init }); return reply('{"a":1}'); } });
  const r = await llm.chat({ model: 'qwen3.5-flash', messages: [{ role: 'user', content: 'hi' }], json: true });
  const body = JSON.parse(sent[0].init.body);
  assert.equal(sent[0].url, 'https://x/v1/chat/completions');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer k');
  assert.equal(body.enable_thinking, false);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(r.content, '{"a":1}');
  assert.ok(Math.abs(r.costUsd - (1000 * 0.10 + 100 * 0.40) / 1e6) < 1e-12);
  assert.equal(llm.totals.calls, 1);
  assert.equal(llm.totals.byModel['qwen3.5-flash'].promptTokens, 1000);
});

test('retries 429 and 5xx, then succeeds; a 400 fails at once', async () => {
  const seq = [fail(429), fail(503), reply('x')];
  let calls = 0;
  const llm = createLlmClient({ apiKey: 'k', sleep: async () => {}, fetchImpl: async () => { calls++; return seq.shift(); } });
  assert.equal((await llm.chat({ model: 'qwen-flash', messages: [] })).content, 'x');
  assert.equal(calls, 3);

  calls = 0;
  const bad = createLlmClient({ apiKey: 'k', sleep: async () => {}, fetchImpl: async () => { calls++; return fail(400, 'bad request'); } });
  await assert.rejects(bad.chat({ model: 'qwen-flash', messages: [] }), (e) => e instanceof LlmHttpError && e.status === 400);
  assert.equal(calls, 1);
});

test('gives up after maxAttempts on a persistent 429', async () => {
  let calls = 0;
  const llm = createLlmClient({ apiKey: 'k', maxAttempts: 3, sleep: async () => {}, fetchImpl: async () => { calls++; return fail(429); } });
  await assert.rejects(llm.chat({ model: 'qwen-flash', messages: [] }), LlmHttpError);
  assert.equal(calls, 3);
  assert.equal(llm.totals.failures, 1);
});

test('budget is a hard stop before any request is sent', async () => {
  let calls = 0;
  const big = { prompt_tokens: 1e6, completion_tokens: 0 }; // $1.50 on qwen4-max
  const llm = createLlmClient({ apiKey: 'k', budgetUsd: 1, fetchImpl: async () => { calls++; return reply('x', big); } });
  await llm.chat({ model: 'qwen4-max', messages: [] });
  await assert.rejects(llm.chat({ model: 'qwen4-max', messages: [] }), LlmBudgetError);
  assert.equal(calls, 1);
});

test('a model with no known price is refused instead of counted as free', async () => {
  const llm = createLlmClient({ apiKey: 'k', fetchImpl: async () => reply('x') });
  await assert.rejects(llm.chat({ model: 'mystery-model', messages: [] }), /no price/);
  assert.throws(() => costUsd('mystery-model', {}), /no price/);
});

test('batch pricing is half, and a missing key fails fast', () => {
  const u = { prompt_tokens: 2e6, completion_tokens: 1e6 };
  assert.equal(costUsd('qwen4-35b-a3b', u, { batch: true }), costUsd('qwen4-35b-a3b', u) / 2);
  const saved = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try { assert.throws(() => createLlmClient({}), /LLM_API_KEY/); } finally { if (saved !== undefined) process.env.LLM_API_KEY = saved; }
});

test('embed returns vectors and counts input tokens', async () => {
  const llm = createLlmClient({ apiKey: 'k', fetchImpl: async () => ok({ data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 10, total_tokens: 10 } }) });
  const r = await llm.embed({ input: ['a'], dimensions: 512 });
  assert.deepEqual(r.vectors, [[0.1, 0.2]]);
  assert.equal(llm.totals.promptTokens, 10);
});

test('openrouter: wire id, reasoning off, require_parameters for JSON, and its reported cost wins', async () => {
  const sent = [];
  const llm = createLlmClient({ provider: 'openrouter', apiKey: 'k', fetchImpl: async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return reply('{}', { prompt_tokens: 1000, completion_tokens: 100, cost: 0.000123 });
  } });
  const r = await llm.chat({ model: 'qwen4-35b-a3b', messages: [], json: true });
  assert.equal(sent[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent[0].body.model, 'qwen/qwen4-35b-a3b');
  assert.deepEqual(sent[0].body.reasoning, { effort: 'none' });
  assert.deepEqual(sent[0].body.provider, { require_parameters: true });
  assert.equal(sent[0].body.enable_thinking, undefined);
  assert.equal(r.costUsd, 0.000123);

  const noCost = createLlmClient({ provider: 'openrouter', apiKey: 'k', fetchImpl: async () => reply('{}', { prompt_tokens: 1e6, completion_tokens: 0, cost: null }) });
  assert.equal((await noCost.chat({ model: 'qwen4-35b-a3b', messages: [] })).costUsd, 0.024, 'falls back to list price');
  assert.throws(() => createLlmClient({ provider: 'nope', apiKey: 'k' }), /unknown LLM provider/);
  await assert.rejects(llm.chat({ model: 'qwen-flash', messages: [] }), /no price for model qwen-flash on openrouter/);
});
