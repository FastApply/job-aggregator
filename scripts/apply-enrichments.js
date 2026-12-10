#!/usr/bin/env node
'use strict';
/**
 * Apply stored LLM enrichments to jobs (src/tasks/apply-enrichments.js).
 *
 *   DATABASE_URL=... node scripts/apply-enrichments.js [--seed-export FILE.jsonl.gz] [--apply]
 *        [--max-outbox 40000] [--batch 1000]
 *
 * --seed-export first records description_sha1 on jobs that lack it, from the job export, for
 * texts that have an enrichment. Dry run by default: prints what would be written.
 */
const fs = require('fs');
const { readJsonl } = require('../src/utils/jsonl');
const { Pool } = require('pg');
const { applyEnrichments, seedHashes } = require('../src/tasks/apply-enrichments');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

// Split on "\n" only (src/utils/jsonl.js); keep just what seeding reads.
async function* readExport(file) {
  for await (const r of readJsonl(file)) yield { id: r.id, description_sha1: r.description_sha1 };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true, query_timeout: 600000 });
  const q = (s, p) => pool.query(s, p);
  try {
    const exportFile = arg('seed-export');
    if (exportFile) {
      const known = new Set((await q('SELECT description_sha1 FROM description_enrichments')).rows.map((r) => r.description_sha1));
      const t = await seedHashes(q, readExport(exportFile), { known, apply, log: console.log });
      console.log('seed:', JSON.stringify(t));
    }
    const t = await applyEnrichments(q, { apply, batch: Number(arg('batch', 1000)), maxOutbox: Number(arg('max-outbox', 40000)), log: console.log });
    console.log('apply:', JSON.stringify(t));
    if (!apply) console.log('dry run; pass --apply to write');
  } finally { await pool.end(); }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
