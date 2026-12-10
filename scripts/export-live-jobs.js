#!/usr/bin/env node
'use strict';
/**
 * Export every live job as gzipped JSON Lines (one job per line), ready to feed to an LLM:
 * descriptions are cleaned to plain text (src/utils/html.js htmlToText, which also undoes the
 * escaped HTML Greenhouse and Teamtailor store) and carry a sha1 of that text, so identical
 * descriptions can be processed once.
 *
 *   DATABASE_URL=... node scripts/export-live-jobs.js [--out ~/agg-exports/jobs-live-YYYYMMDD.jsonl.gz] [--batch 5000] [--max-batches N]
 *
 * Read-only. Walks jobs by primary key in batches (no long-running query or snapshot on prod),
 * and is resumable: progress is kept in <out>.state.json and each batch is appended as its own
 * gzip member, which zcat, gunzip and Node's zlib all read as one stream. Re-running continues
 * after the last written id; delete both files to start over.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Pool, types } = require('pg');

// Timestamps are stored without a zone, in UTC. node-pg would read them as local time and shift
// them; keep the stored value and mark it UTC.
types.setTypeParser(1114, (v) => `${v.replace(' ', 'T')}Z`);
const { htmlToText } = require('../src/utils/html');
const { descriptionSha1 } = require('../src/enrich/description-hash');
const { toJsonLine } = require('../src/utils/jsonl');

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const OUT = arg('out', path.join(os.homedir(), 'agg-exports', `jobs-live-${day}.jsonl.gz`));
const STATE = `${OUT}.state.json`;
const BATCH = Number(arg('batch', 5000));
const MAX_BATCHES = Number(arg('max-batches', Infinity)); // for a quick trial run

const SQL = `
  SELECT j.id, j.external_id, j.url, j.title, coalesce(nullif(e.display_name, ''), c.company_name) AS company,
         c.employer_id, j.company_id, j.ats, j.department, j.location, j.workplace_type, j.employment_type,
         j.experience_level, j.visa_sponsorship, j.is_remote, j.remote_worldwide, j.role_category,
         j.salary_min, j.salary_max, j.salary_currency, j.salary_interval, j.salary_min_annual, j.salary_max_annual,
         j.posted_at, j.first_seen_at, j.last_seen_at, j.description
    FROM jobs j
    LEFT JOIN companies c ON c.id = j.company_id
    LEFT JOIN employers e ON e.id = c.employer_id
   WHERE j.id > $1 AND j.removed_at IS NULL
   ORDER BY j.id
   LIMIT $2`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8'))
    : { lastId: 0, jobs: 0, withDescription: 0, bytes: 0, startedAt: new Date().toISOString() };
  if (!fs.existsSync(STATE) && fs.existsSync(OUT)) throw new Error(`${OUT} exists without a state file; move it away first`);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true, query_timeout: 600000, statement_timeout: 600000 });
  let failures = 0, batches = 0;
  const t0 = Date.now(), startJobs = state.jobs;
  for (;;) {
    let rows;
    try {
      ({ rows } = await pool.query(SQL, [state.lastId, BATCH]));
      failures = 0;
    } catch (err) {
      if (++failures > 20) throw err;
      console.error(`batch after id ${state.lastId} failed (${err.message}); retry ${failures} in ${5 * failures}s`);
      await sleep(5000 * failures);
      continue;
    }
    if (!rows.length) break;
    batches++;
    const lines = rows.map((r) => {
      const description = htmlToText(r.description);
      if (description) state.withDescription++;
      return toJsonLine({
        ...r,
        description,
        description_sha1: descriptionSha1(r.description), // same hash the crawl upsert records
      });
    });
    const gz = zlib.gzipSync(lines.join('\n') + '\n', { level: 6 });
    fs.appendFileSync(OUT, gz);
    state.lastId = rows[rows.length - 1].id;
    state.jobs += rows.length;
    state.bytes += gz.length;
    fs.writeFileSync(STATE, JSON.stringify(state));
    if (state.jobs % (BATCH * 20) < BATCH) {
      const rate = (state.jobs - startJobs) / ((Date.now() - t0) / 1000);
      console.log(`${new Date().toISOString().slice(11, 19)} ${state.jobs} jobs, ${(state.bytes / 1e9).toFixed(2)} GB gz, ${Math.round(rate)}/s, last id ${state.lastId}`);
    }
    if (batches >= MAX_BATCHES) { await pool.end(); console.log(`stopped after ${batches} batches (--max-batches); re-run to continue`); return; }
  }
  await pool.end();
  state.finishedAt = new Date().toISOString();
  fs.writeFileSync(STATE, JSON.stringify(state));
  console.log(`DONE ${state.jobs} jobs (${state.withDescription} with description), ${(state.bytes / 1e9).toFixed(2)} GB -> ${OUT}`);
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
