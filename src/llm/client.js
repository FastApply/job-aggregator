'use strict';
/**
 * The one way this codebase calls an LLM: Qwen models over an OpenAI-compatible API, served by
 * Alibaba Cloud Model Studio or OpenRouter (LLM_PROVIDER, default alibaba). Every caller goes
 * through here so retries, cost accounting and the spend cap live in one place.
 *
 *   const llm = createLlmClient({ provider: 'openrouter', budgetUsd: 5 });
 *   const { content, usage, costUsd } = await llm.chat({ model: 'qwen4-35b-a3b', messages, json: true });
 *
 * Callers name logical models; src/llm/prices.js maps them to each provider's id and price.
 *
 * - Thinking is OFF unless asked for: qwen3.5 and qwen4 think by default, which multiplies the
 *   billed output tokens for no gain on extraction work. Alibaba takes enable_thinking:false,
 *   OpenRouter reasoning.effort "none".
 * - On OpenRouter, JSON requests set provider.require_parameters so the request is only routed
 *   to upstream hosts that honour response_format, and the cost OpenRouter reports is used.
 * - Retries 429, 5xx and network timeouts with exponential backoff and jitter; any other 4xx is
 *   the request's fault and fails at once.
 * - budgetUsd is a hard stop: once the running total reaches it, further calls throw
 *   LlmBudgetError before any request is sent. The total counts real usage reported by the API.
 */
const { PROVIDERS, modelInfo, costUsd } = require('./prices');

const DEFAULT_BASE_URL = PROVIDERS.alibaba.baseUrl;

class LlmBudgetError extends Error {
  constructor(spent, budget) {
    super(`LLM budget reached: spent $${spent.toFixed(4)} of $${budget}`);
    this.name = 'LlmBudgetError';
  }
}

class LlmHttpError extends Error {
  constructor(status, body) {
    super(`LLM API ${status}: ${String(body || '').slice(0, 300)}`);
    this.name = 'LlmHttpError';
    this.status = status;
  }
}

const retryable = (err) => err.name === 'TimeoutError' || err.name === 'AbortError'
  || err.code === 'ECONNRESET' || err.cause?.code === 'ECONNRESET' || err.message === 'fetch failed'
  || (err instanceof LlmHttpError && (err.status === 429 || err.status >= 500));

function createLlmClient({
  provider = process.env.LLM_PROVIDER || 'alibaba',
  apiKey = process.env[PROVIDERS[provider]?.keyEnv || 'LLM_API_KEY'],
  baseUrl = process.env.LLM_BASE_URL || PROVIDERS[provider]?.baseUrl,
  budgetUsd = Infinity,
  timeoutMs = 60000,
  maxAttempts = 6,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!PROVIDERS[provider]) throw new Error(`unknown LLM provider ${provider}`);
  if (!apiKey) throw new Error(`${PROVIDERS[provider].keyEnv} is not set`);
  const totals = { calls: 0, failures: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, byModel: {} };

  async function post(path, body) {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetchImpl(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const err = new LlmHttpError(res.status, await res.text().catch(() => ''));
          err.retryAfterMs = Number(res.headers?.get?.('retry-after')) * 1000 || null;
          throw err;
        }
        return await res.json();
      } catch (err) {
        if (attempt >= maxAttempts || !retryable(err)) { totals.failures++; throw err; }
        // Honour the server's Retry-After; rate limits get a longer floor than other failures.
        const backoff = Math.min(60000, (err.status === 429 ? 5000 : 1000) * 2 ** (attempt - 1)) * (0.5 + Math.random());
        await sleep(Math.max(err.retryAfterMs || 0, backoff));
      }
    }
  }

  function account(model, usage) {
    // OpenRouter states what it charged; otherwise price the reported tokens ourselves.
    const reported = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null;
    const cost = provider === 'openrouter' && reported !== null ? reported : costUsd(model, usage, { provider });
    const m = totals.byModel[model] || (totals.byModel[model] = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 });
    for (const t of [totals, m]) {
      t.calls++;
      t.promptTokens += usage?.prompt_tokens || 0;
      t.completionTokens += usage?.completion_tokens || 0;
      t.costUsd += cost;
    }
    return cost;
  }

  function checkBudget(model) {
    modelInfo(provider, model); // refuses a model with no known price before spending anything
    if (totals.costUsd >= budgetUsd) throw new LlmBudgetError(totals.costUsd, budgetUsd);
  }

  async function chat({ model, messages, json = false, maxTokens = 1024, temperature = 0, thinking = false }) {
    checkBudget(model);
    const body = { model: modelInfo(provider, model).id, messages, max_tokens: maxTokens, temperature };
    if (provider === 'openrouter') {
      if (!thinking) body.reasoning = { effort: 'none' };
      if (json) body.provider = { require_parameters: true };
    } else {
      body.enable_thinking = thinking;
    }
    if (json) body.response_format = { type: 'json_object' };
    const data = await post('/chat/completions', body);
    const usage = data.usage || {};
    return { content: data.choices?.[0]?.message?.content ?? null, usage, costUsd: account(model, usage) };
  }

  async function embed({ model = 'text-embedding-v4', input, dimensions }) {
    checkBudget(model);
    const body = { model: modelInfo(provider, model).id, input, encoding_format: 'float' };
    if (dimensions) body.dimensions = dimensions;
    const data = await post('/embeddings', body);
    const usage = { prompt_tokens: data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0, completion_tokens: 0 };
    return { vectors: (data.data || []).map((d) => d.embedding), usage, costUsd: account(model, usage) };
  }

  return { chat, embed, totals, provider };
}

module.exports = { createLlmClient, LlmBudgetError, LlmHttpError, DEFAULT_BASE_URL };
