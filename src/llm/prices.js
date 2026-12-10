'use strict';
/**
 * Where each logical model is served, under which id, and at what list price (USD per million
 * tokens). Callers name the logical model ('qwen4-35b-a3b'); the provider decides the wire id.
 *
 * - alibaba: Model Studio, Singapore region, from
 *   https://www.alibabacloud.com/help/en/model-studio/model-pricing (read 2026-12-10). Batch calls
 *   bill input and output at 50%.
 * - openrouter: from GET https://openrouter.ai/api/v1/models (read 2026-12-10). OpenRouter also
 *   reports the charged cost on every response (usage.cost); the client prefers that figure.
 *
 * Used to keep a running spend total and enforce a budget; the provider's bill is the source of
 * truth. A model missing here is refused, so a cost can never be silently counted as zero.
 */
const PROVIDERS = {
  alibaba: {
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'LLM_API_KEY',
    models: {
      'qwen4-35b-a3b': { id: 'qwen4-35b-a3b', input: 0.06, output: 0.36 },
      'qwen3.5-flash': { id: 'qwen3.5-flash', input: 0.10, output: 0.40 },
      'qwen-flash': { id: 'qwen-flash', input: 0.05, output: 0.40 },
      'qwen4-max': { id: 'qwen4-max', input: 1.50, output: 4.50 },
      'text-embedding-v4': { id: 'text-embedding-v4', input: 0.07, output: 0 },
    },
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    models: {
      'qwen4-35b-a3b': { id: 'qwen/qwen4-35b-a3b', input: 0.024, output: 0.144 },
      'qwen3.5-flash': { id: 'qwen/qwen3.5-flash-02-23', input: 0.065, output: 0.26 },
      'qwen3.5-9b': { id: 'qwen/qwen3.5-9b', input: 0.084, output: 0.124 },
      'qwen4-max': { id: 'qwen/qwen4-max', input: 1.425, output: 4.275 },
      'qwen3-embedding-8b': { id: 'qwen/qwen3-embedding-8b', input: 0.01, output: 0 },
    },
  },
};

function modelInfo(provider, model) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`unknown LLM provider ${provider}`);
  const m = p.models[model];
  if (!m) throw new Error(`no price for model ${model} on ${provider}; add it to src/llm/prices.js`);
  return m;
}

function costUsd(model, usage = {}, { batch = false, provider = 'alibaba' } = {}) {
  const p = modelInfo(provider, model);
  const input = Number(usage.prompt_tokens) || 0;
  const output = Number(usage.completion_tokens) || 0;
  return ((input * p.input + output * p.output) / 1e6) * (batch ? 0.5 : 1);
}

module.exports = { PROVIDERS, modelInfo, costUsd };
