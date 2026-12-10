#!/usr/bin/env node
'use strict';
/**
 * Compare Qwen models on job extraction before choosing one for the backfill.
 *
 *   DATABASE_URL=... [LLM_PROVIDER=openrouter OPENROUTER_API_KEY=... | LLM_API_KEY=...] node scripts/llm-eval.js [--out DIR] [--budget 3]
 *     [--models qwen4-35b-a3b,qwen3.5-flash,qwen-flash] [--reference qwen4-max] [--n 300]
 *
 * Read-only against the database. Steps, each cached in --out so a rerun only pays for what is
 * missing:
 *   1. sample.jsonl: ~1/3 live jobs that carry a structured salary (ground truth for salary),
 *      ~2/3 a random spread of live jobs, at most 25 per ATS.
 *   2. results-<model>.jsonl: one extraction per job per model (src/enrich/llm-extract.js).
 *   3. report.md: cost, speed, field fill, salary accuracy against the structured salary, and
 *      agreement with the reference model on every other field; samples.md for eyeballing skills.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Pool } = require('pg');
const { createLlmClient, LlmBudgetError } = require('../src/llm/client');
const { extractJob, postingText, amountInQuote, parseExtraction, PROMPT_VERSION } = require('../src/enrich/llm-extract');

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const OUT = arg('out', path.join(os.homedir(), 'agg-logs', 'llm-eval'));
const BUDGET = Number(arg('budget', 3));
const N = Number(arg('n', 300));
const PROVIDER = process.env.LLM_PROVIDER || 'alibaba';
const MODELS = arg('models', PROVIDER === 'openrouter' ? 'qwen4-35b-a3b,qwen3.5-flash,qwen3.5-9b' : 'qwen4-35b-a3b,qwen3.5-flash,qwen-flash').split(',');
const REFERENCE = arg('reference', 'qwen4-max');
// Results are cached per model AND prompt version. extract-v1 files keep their original name.
// --ref-version lets a new prompt be scored against cached reference answers from an older one,
// so the expensive reference model is not rerun for every prompt change.
const REF_VERSION = arg('ref-version', PROMPT_VERSION);
const resultsFile = (model, version) => path.join(OUT, version === 'extract-v1' ? `results-${model}.jsonl` : `results-${model}@${version}.jsonl`);
const CONCURRENCY = Number(arg('concurrency', 8));
// New OpenRouter accounts get 20 requests/minute on qwen4-max; two at a time stays under it.
const REF_CONCURRENCY = Number(arg('ref-concurrency', 2));

const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// One row per job: the last line written wins, so a retried job replaces its earlier error.
const latest = (rows) => [...new Map(rows.map((r) => [r.id, r])).values()];
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');

const SAMPLE_SQL = (withSalary, limit) => `
  WITH s AS (
    SELECT j.id, j.title, j.description, j.location, j.ats, j.company_id,
           j.salary_min, j.salary_max, j.salary_currency, j.salary_interval,
           j.experience_level, j.workplace_type, j.employment_type, j.visa_sponsorship, j.role_category,
           row_number() OVER (PARTITION BY j.ats ORDER BY random()) AS per_ats
      FROM jobs j TABLESAMPLE SYSTEM (0.2)
     WHERE j.removed_at IS NULL AND length(j.description) > 300
       AND ${withSalary ? 'j.salary_min_annual IS NOT NULL' : 'TRUE'})
  SELECT s.*, coalesce(nullif(e.display_name, ''), c.company_name) AS company_name
    FROM s LEFT JOIN companies c ON c.id = s.company_id LEFT JOIN employers e ON e.id = c.employer_id
   WHERE s.per_ats <= 25 ORDER BY random() LIMIT ${limit}`;

async function loadSample() {
  const file = path.join(OUT, 'sample.jsonl');
  const cached = readJsonl(file);
  if (cached.length) return cached;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true, statement_timeout: 600000 });
  try {
    const salaried = (await pool.query(SAMPLE_SQL(true, Math.round(N / 3)))).rows.map((r) => ({ ...r, group: 'salary' }));
    const ids = new Set(salaried.map((r) => r.id));
    const spread = (await pool.query(SAMPLE_SQL(false, N))).rows.filter((r) => !ids.has(r.id))
      .slice(0, N - salaried.length).map((r) => ({ ...r, group: 'spread' }));
    const rows = [...salaried, ...spread];
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return rows;
  } finally { await pool.end(); }
}

async function runModel(llm, model, jobs, concurrency = CONCURRENCY, version = PROMPT_VERSION) {
  const file = resultsFile(model, version);
  // Only successful answers count as done: failed calls are retried on the next run.
  const done = new Set(latest(readJsonl(file)).filter((r) => !r.error).map((r) => r.id));
  const todo = jobs.filter((j) => !done.has(j.id));
  let i = 0, stop = null;
  const worker = async () => {
    while (!stop && i < todo.length) {
      const job = todo[i++];
      const t0 = Date.now();
      try {
        const r = await extractJob(llm, job, { model });
        fs.appendFileSync(file, JSON.stringify({ id: job.id, ms: Date.now() - t0, ...r }) + '\n');
      } catch (err) {
        if (err instanceof LlmBudgetError) { stop = err; return; }
        fs.appendFileSync(file, JSON.stringify({ id: job.id, ms: Date.now() - t0, model, error: err.message }) + '\n');
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  console.log(`${model}: ${todo.length} run, spent so far $${llm.totals.costUsd.toFixed(4)}`);
  if (stop) throw stop;
  return latest(readJsonl(file));
}

// --- scoring ---------------------------------------------------------------------------------

const near = (a, b) => a !== null && b !== null && Math.abs(Number(a) - Number(b)) <= 0.01 * Math.max(1, Number(b));
const lc = (s) => String(s || '').toLowerCase();
const jaccard = (a, b) => {
  const A = new Set(a.map((k) => lc(k.name))), B = new Set(b.map((k) => lc(k.name)));
  const inter = [...A].filter((x) => B.has(x)).length;
  return A.size + B.size ? inter / (A.size + B.size - inter) : 1;
};

// The stored structured salary is ground truth only where the posting text actually states it;
// otherwise no reader of the text could find it.
function salaryTruth(job) {
  const min = Number(job.salary_min), max = Number(job.salary_max);
  const text = postingText(job);
  const has = (n) => Number.isFinite(n) && n > 0 && amountInQuote(n, text);
  if (!has(min) && !has(max)) return null;
  return { min: has(min) ? min : null, max: has(max) ? max : null };
}

function score(model, results, jobs, ref) {
  const byId = new Map(results.map((r) => [r.id, r]));
  const refById = new Map((ref || []).map((r) => [r.id, r]));
  const s = { model, n: 0, errors: 0, unparsed: 0, cost: 0, inTok: 0, outTok: 0, ms: [], issues: {}, fill: {},
    salaryTruth: 0, salaryFound: 0, salaryExact: 0, agree: {}, agreeN: {}, skillsJ: [] };
  const FIELDS = ['experience_level', 'workplace', 'employment_type', 'job_function', 'visa_sponsorship'];
  for (const job of jobs) {
    const r = byId.get(job.id);
    if (!r) continue;
    s.n++;
    if (r.error) { s.errors++; continue; }
    s.cost += r.costUsd || 0; s.inTok += r.usage?.prompt_tokens || 0; s.outTok += r.usage?.completion_tokens || 0; s.ms.push(r.ms);
    for (const i of r.issues || []) s.issues[i] = (s.issues[i] || 0) + 1;
    const f = r.fields;
    if (!f) { s.unparsed++; continue; }
    const filled = { salary: !!f.salary, experience_level: !!f.experience_level, years: f.years_experience_min !== null,
      visa: !!f.visa_sponsorship, workplace: !!f.workplace, employment_type: !!f.employment_type,
      job_function: !!f.job_function, occupation: !!f.occupation?.title, education: !!f.education_min,
      credentials: (f.credentials || []).length > 0, skills: f.key_skills.length > 0 };
    for (const [k, v] of Object.entries(filled)) s.fill[k] = (s.fill[k] || 0) + (v ? 1 : 0);

    if (job.group === 'salary') {
      const t = salaryTruth(job);
      if (t) {
        s.salaryTruth++;
        if (f.salary) {
          s.salaryFound++;
          const ok = (t.min === null || near(f.salary.min, t.min) || near(f.salary.max, t.min))
            && (t.max === null || near(f.salary.max, t.max) || near(f.salary.min, t.max));
          if (ok) s.salaryExact++;
        }
      }
    }

    const rf = refById.get(job.id)?.fields;
    if (rf) {
      for (const k of FIELDS) {
        if (rf[k] === null || rf[k] === undefined) continue;
        s.agreeN[k] = (s.agreeN[k] || 0) + 1;
        if (f[k] === rf[k]) s.agree[k] = (s.agree[k] || 0) + 1;
      }
      if (rf.occupation?.isco08) {
        s.agreeN.isco4 = (s.agreeN.isco4 || 0) + 1;
        s.agreeN.isco1 = (s.agreeN.isco1 || 0) + 1;
        if (f.occupation?.isco08 === rf.occupation.isco08) s.agree.isco4 = (s.agree.isco4 || 0) + 1;
        if (f.occupation?.isco08?.[0] === rf.occupation.isco08[0]) s.agree.isco1 = (s.agree.isco1 || 0) + 1;
      }
      if (rf.key_skills.length) s.skillsJ.push(jaccard(f.key_skills, rf.key_skills));
    }
  }
  return s;
}

// How the values already stored in the database compare with the reference, for context.
function scoreStored(jobs, ref) {
  const refById = new Map(ref.map((r) => [r.id, r]));
  const out = { experience_level: [0, 0], workplace: [0, 0] };
  const wp = (v) => ({ remote: 'remote', hybrid: 'hybrid', onsite: 'onsite', 'on-site': 'onsite', on_site: 'onsite' }[lc(v)] || null);
  for (const job of jobs) {
    const rf = refById.get(job.id)?.fields;
    if (!rf) continue;
    if (rf.experience_level) { out.experience_level[1]++; if (job.experience_level === rf.experience_level) out.experience_level[0]++; }
    if (rf.workplace) { out.workplace[1]++; if (wp(job.workplace_type) === rf.workplace) out.workplace[0]++; }
  }
  return out;
}

function report(jobs, scores, stored, totals) {
  const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 0; };
  const L = [];
  L.push(`# Qwen extraction comparison`, '', `${jobs.length} live jobs (${jobs.filter((j) => j.group === 'salary').length} with a structured salary), ${new Date().toISOString().slice(0, 10)}. Provider: ${PROVIDER}. Prompt ${PROMPT_VERSION}. Reference model: ${REFERENCE} (${REF_VERSION}). Spent in this run (cached results not counted): $${totals.costUsd.toFixed(4)}.`, '');
  L.push('## Cost and speed', '', '| model | jobs | errors | unparsed | $ per 1k jobs | $ for 6.2M jobs | avg in tok | avg out tok | median s |', '|---|---|---|---|---|---|---|---|---|');
  for (const s of scores) {
    const ok = s.n - s.errors;
    L.push(`| ${s.model} | ${s.n} | ${s.errors} | ${s.unparsed} | ${(1000 * s.cost / Math.max(1, ok)).toFixed(3)} | ${Math.round(6.2e6 * s.cost / Math.max(1, ok))} | ${Math.round(s.inTok / Math.max(1, ok))} | ${Math.round(s.outTok / Math.max(1, ok))} | ${(median(s.ms) / 1000).toFixed(1)} |`);
  }
  L.push('', '## Salary against the structured salary', '', 'Only jobs whose posting text states the stored amount count.', '', '| model | jobs with salary in text | found | found and correct |', '|---|---|---|---|');
  for (const s of scores) L.push(`| ${s.model} | ${s.salaryTruth} | ${pct(s.salaryFound, s.salaryTruth)} | ${pct(s.salaryExact, s.salaryTruth)} |`);
  const keys = ['experience_level', 'workplace', 'employment_type', 'job_function', 'visa_sponsorship', 'isco4', 'isco1'];
  L.push('', `## Agreement with ${REFERENCE}`, '', `isco4 = same ISCO-08 unit group, isco1 = same major group. skills = average overlap (Jaccard) of skill names.`, '',
    `| model | ${keys.join(' | ')} | skills |`, `|---|${keys.map(() => '---').join('|')}|---|`);
  for (const s of scores.filter((x) => x.model !== REFERENCE)) {
    L.push(`| ${s.model} | ${keys.map((k) => pct(s.agree[k] || 0, s.agreeN[k] || 0)).join(' | ')} | ${s.skillsJ.length ? (s.skillsJ.reduce((a, b) => a + b, 0) / s.skillsJ.length).toFixed(2) : 'n/a'} |`);
  }
  L.push(`| stored values today | ${pct(...stored.experience_level)} | ${pct(...stored.workplace)} | | | | | | |`);
  const fk = ['salary', 'experience_level', 'years', 'visa', 'workplace', 'employment_type', 'job_function', 'occupation', 'education', 'credentials', 'skills'];
  L.push('', '## Field fill', '', `| model | ${fk.join(' | ')} |`, `|---|${fk.map(() => '---').join('|')}|`);
  for (const s of scores) L.push(`| ${s.model} | ${fk.map((k) => pct(s.fill[k] || 0, s.n - s.errors - s.unparsed)).join(' | ')} |`);
  L.push('', '## Dropped by validation', '');
  for (const s of scores) L.push(`- ${s.model}: ${Object.entries(s.issues).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  return L.join('\n') + '\n';
}

function samples(jobs, all, n = 25) {
  const L = ['# Side-by-side samples', ''];
  for (const job of jobs.filter((j) => j.group === 'spread').slice(0, n)) {
    L.push(`## ${job.title} — ${job.company_name || '?'} (${job.ats}, job ${job.id})`, '');
    for (const [model, rows] of Object.entries(all)) {
      const f = rows.find((r) => r.id === job.id)?.fields;
      if (!f) { L.push(`- **${model}**: (no result)`); continue; }
      const sal = f.salary ? `${f.salary.min ?? ''}-${f.salary.max ?? ''} ${f.salary.currency}/${f.salary.interval}` : '-';
      L.push(`- **${model}**: ${f.experience_level || '-'} · ${f.workplace || '-'} · ${f.job_function || '-'} · ${f.occupation.title || '-'} (${f.occupation.isco08 || '-'}) · salary ${sal}`,
        `  skills: ${f.key_skills.map((k) => `${k.name}${k.required ? '' : '*'}${k.years ? ` ${k.years}y` : ''}`).join(', ')}`);
    }
    L.push('');
  }
  return L.join('\n') + '\n* = nice to have\n';
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const jobs = await loadSample();
  console.log(`sample: ${jobs.length} jobs (${jobs.filter((j) => j.group === 'salary').length} with salary), out: ${OUT}`);
  const llm = createLlmClient({ budgetUsd: BUDGET });
  const all = {};
  const byId = new Map(jobs.map((j) => [j.id, j]));
  for (const m of [...MODELS, REFERENCE]) {
    const rows = m === REFERENCE ? await runModel(llm, m, jobs, REF_CONCURRENCY, REF_VERSION) : await runModel(llm, m, jobs, CONCURRENCY);
    // Re-validate saved answers with the current parser, so parser fixes need no new API calls.
    all[m] = rows.map((r) => {
      const job = byId.get(r.id);
      return r.raw && job ? { ...r, ...parseExtraction(r.raw, `${job.title || ''} ${job.location || ''} ${postingText(job)}`) } : r;
    });
  }
  const scores = [...MODELS, REFERENCE].map((m) => score(m, all[m], jobs, all[REFERENCE]));
  fs.writeFileSync(path.join(OUT, `report-${PROMPT_VERSION}.md`), report(jobs, scores, scoreStored(jobs, all[REFERENCE]), llm.totals));
  fs.writeFileSync(path.join(OUT, `samples-${PROMPT_VERSION}.md`), samples(jobs, all));
  console.log(`spent this run: $${llm.totals.costUsd.toFixed(4)}; wrote report.md and samples.md`);
}

if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

module.exports = { score, salaryTruth, jaccard };
