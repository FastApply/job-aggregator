#!/usr/bin/env node
'use strict';
/**
 * Grow the skill vocabulary and resolve LLM-written names (src/enrich/build-skills.js).
 *
 *   DATABASE_URL=... [LLM_PROVIDER=openrouter OPENROUTER_API_KEY=...] node scripts/build-skills.js
 *        [--apply] [--no-embed] [--min-seen 2] [--merge-sim 0.92] [--esco-sim 0.88] [--budget 1]
 *
 * Dry run by default: prints counts and sample merges/links to review before writing.
 * Embeddings: qwen3-embedding-8b on OpenRouter (~$0.01 per million tokens), 512 dimensions.
 */
const { Pool } = require('pg');
const { buildVocabulary } = require('../src/enrich/build-skills');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

async function main() {
  let embed = null;
  if (!process.argv.includes('--no-embed')) {
    const { createLlmClient } = require('../src/llm/client');
    const llm = createLlmClient({ budgetUsd: Number(arg('budget', 1)) });
    const model = arg('embed-model', 'qwen3-embedding-8b');
    embed = async (texts) => {
      const out = [];
      for (let i = 0; i < texts.length; i += 128) out.push(...(await llm.embed({ model, input: texts.slice(i, i + 128), dimensions: 512 })).vectors);
      return out;
    };
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true });
  try {
    const t = await buildVocabulary((s, p) => pool.query(s, p), {
      embed, apply: process.argv.includes('--apply'), minSeen: Number(arg('min-seen', 2)),
      mergeSim: Number(arg('merge-sim', 0.92)), escoSim: Number(arg('esco-sim', 0.88)), log: console.log,
    });
    console.log(JSON.stringify(t, null, 2));
    if (!t.applied) console.log('dry run; pass --apply to write');
  } finally { await pool.end(); }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
