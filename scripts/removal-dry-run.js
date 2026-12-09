#!/usr/bin/env node
/**
 * What the job-removal rules would remove right now. Read-only: one READ ONLY transaction, no
 * writes, no network beyond the database.
 *
 *   DATABASE_URL=<prod> node scripts/removal-dry-run.js
 *
 * Rule A (live, armed by SYNC_ABSENCE_REMOVAL=1, src/db/repositories/jobs.js syncForCompany): a job
 * missing from ABSENT_LIMIT (3) successful syncs in a row is retired at its company's next
 * countable sync, except
 *   - on platforms in ABSENCE_REMOVAL_SKIP_ATS (default workday), which count but never remove;
 *   - when the removal would take more than half of a board with more than 20 live jobs (the
 *     mass-removal guard holds the whole company).
 * The same skip list and guard functions are used here, so the report matches what a sync does.
 *
 * Rule B (not built yet): a board whose crawls have answered empty since more than EMPTY_DAYS
 * (default 7) ago, last outcome still 'empty' (companies.empty_since, migration 0008). Its live
 * jobs are candidates; the absence counter never touches them because it ignores empty syncs.
 *
 * Env: EMPTY_DAYS (7), TOP (20 rows per list), ABSENCE_REMOVAL_SKIP_ATS, SYNC_ABSENT_LIMIT.
 */
'use strict';

const jobsRepo = require('../src/db/repositories/jobs');
const { ABSENT_LIMIT, absenceRemovalSkipAts, massRemovalHeld } = jobsRepo;

const CHUNK = 1000;

/**
 * Rule A, from the due counts. `due` is [{ company_id, ats, company_name, doomed }], `live` a Map
 * company_id -> live jobs. Pure, for the tests.
 */
function planRuleA(due, live, skip) {
  const byAts = new Map();
  const held = [];
  const row = (ats) => {
    if (!byAts.has(ats)) byAts.set(ats, { ats, skipped: skip.has(ats), companies: 0, remove: 0, heldCompanies: 0, held: 0, skippedJobs: 0 });
    return byAts.get(ats);
  };
  for (const d of due) {
    const ats = String(d.ats || '').toLowerCase() || '(none)';
    const r = row(ats);
    if (r.skipped) { r.skippedJobs += d.doomed; continue; }
    const n = live.get(String(d.company_id)) || 0;
    if (massRemovalHeld(d.doomed, n)) {
      r.heldCompanies += 1; r.held += d.doomed;
      held.push({ ...d, ats, live: n });
    } else {
      r.companies += 1; r.remove += d.doomed;
    }
  }
  const rows = [...byAts.values()].sort((a, b) => (b.remove - a.remove) || (b.held - a.held) || (b.skippedJobs - a.skippedJobs));
  held.sort((a, b) => b.doomed - a.doomed);
  return { rows, held };
}

async function liveCounts(q, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { rows } = await q(
      `SELECT company_id, count(*) AS n FROM jobs
        WHERE removed_at IS NULL AND company_id = ANY(?::bigint[])
        GROUP BY company_id`,
      [ids.slice(i, i + CHUNK)]
    );
    for (const r of rows) out.set(String(r.company_id), Number(r.n));
  }
  return out;
}

async function companiesById(q, ids, cols) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { rows } = await q(`SELECT ${cols} FROM companies WHERE id = ANY(?::bigint[])`, [ids.slice(i, i + CHUNK)]);
    for (const r of rows) out.set(String(r.id), r);
  }
  return out;
}

const pad = (v, w) => String(v).padStart(w);
const padr = (v, w) => String(v).padEnd(w);

async function ruleA(q, top) {
  const skip = absenceRemovalSkipAts();
  if (!Number.isInteger(ABSENT_LIMIT) || ABSENT_LIMIT < 1) throw new Error(`bad SYNC_ABSENT_LIMIT ${ABSENT_LIMIT}`);
  // The limit is a validated integer literal, not a parameter, so the planner can prove the
  // predicate implies the partial index's (absent_syncs > 0) and use idx_jobs_absent_syncs.
  const { rows: dueRows } = await q(
    `SELECT company_id, count(*) AS n FROM jobs
      WHERE removed_at IS NULL AND absent_syncs >= ${ABSENT_LIMIT}
      GROUP BY company_id`
  );
  const ids = dueRows.map((r) => String(r.company_id));
  const cos = await companiesById(q, ids, 'id, ats, company_name');
  const due = dueRows.map((r) => {
    const c = cos.get(String(r.company_id)) || {};
    return { company_id: String(r.company_id), ats: c.ats, company_name: c.company_name, doomed: Number(r.n) };
  });
  // Live counts only where the guard can matter: skip-listed companies are excluded outright.
  const need = due.filter((d) => !skip.has(String(d.ats || '').toLowerCase())).map((d) => d.company_id);
  const live = await liveCounts(q, need);
  const { rows, held } = planRuleA(due, live, skip);

  const armed = process.env.SYNC_ABSENCE_REMOVAL === '1';
  console.log(`RULE A: jobs live with absent_syncs >= ${ABSENT_LIMIT} (removed at the company's next countable sync)`);
  console.log(`  skip-listed platforms: ${[...skip].join(', ') || '(none)'}; SYNC_ABSENCE_REMOVAL in this shell: ${armed ? '1' : 'unset'} (the crawler's own env decides)`);
  console.log(`  ${padr('ats', 18)}${pad('companies', 10)}${pad('remove', 10)}${pad('held cos', 10)}${pad('held jobs', 11)}${pad('skipped', 10)}`);
  const tot = { companies: 0, remove: 0, heldCompanies: 0, held: 0, skippedJobs: 0 };
  for (const r of rows) {
    for (const k of Object.keys(tot)) tot[k] += r[k];
    console.log(`  ${padr(r.ats + (r.skipped ? ' (skip)' : ''), 18)}${pad(r.companies, 10)}${pad(r.remove, 10)}${pad(r.heldCompanies, 10)}${pad(r.held, 11)}${pad(r.skippedJobs, 10)}`);
  }
  console.log(`  ${padr('TOTAL', 18)}${pad(tot.companies, 10)}${pad(tot.remove, 10)}${pad(tot.heldCompanies, 10)}${pad(tot.held, 11)}${pad(tot.skippedJobs, 10)}`);
  if (held.length) {
    console.log(`  held by the mass-removal guard (top ${Math.min(top, held.length)} of ${held.length}):`);
    for (const h of held.slice(0, top)) {
      console.log(`    ${pad(h.company_id, 9)}  ${padr(h.ats, 16)}${pad(h.doomed, 7)} / ${padr(h.live, 7)} ${h.company_name || ''}`);
    }
  }
}

async function ruleB(q, top, days) {
  let boards;
  try {
    ({ rows: boards } = await q(
      `SELECT id, ats, company_name, empty_since FROM companies
        WHERE last_crawl_outcome = 'empty' AND empty_since < NOW() - make_interval(days => ?::int)`,
      [days]
    ));
  } catch (e) {
    if (e.code === '42703') { console.log('RULE B: companies.empty_since does not exist yet (apply migration 0008).'); return; }
    throw e;
  }
  const live = await liveCounts(q, boards.map((b) => String(b.id)));
  const list = boards.map((b) => ({ ...b, live: live.get(String(b.id)) || 0 })).sort((a, b) => b.live - a.live);
  const withJobs = list.filter((b) => b.live > 0);
  const byAts = new Map();
  for (const b of withJobs) {
    const r = byAts.get(b.ats) || { boards: 0, jobs: 0 };
    r.boards += 1; r.jobs += b.live; byAts.set(b.ats, r);
  }
  console.log(`\nRULE B (not built): boards empty since > ${days} days ago, last outcome 'empty'`);
  console.log(`  boards: ${list.length}, with live jobs: ${withJobs.length}, live jobs: ${withJobs.reduce((s, b) => s + b.live, 0)}`);
  for (const [ats, r] of [...byAts.entries()].sort((a, b) => b[1].jobs - a[1].jobs)) {
    console.log(`  ${padr(ats, 18)}${pad(r.boards, 8)} boards${pad(r.jobs, 10)} jobs`);
  }
  if (withJobs.length) {
    console.log(`  top ${Math.min(top, withJobs.length)} by live jobs:`);
    for (const b of withJobs.slice(0, top)) {
      const since = b.empty_since instanceof Date ? b.empty_since.toISOString().slice(0, 10) : String(b.empty_since).slice(0, 10);
      console.log(`    ${pad(b.id, 9)}  ${padr(b.ats, 16)}${pad(b.live, 7)}  empty since ${since}  ${b.company_name || ''}`);
    }
  }
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required (read-only report against Postgres).'); process.exit(2); }
  const { transaction, closeDb } = require('../src/db/connection');
  const days = parseInt(process.env.EMPTY_DAYS || '7', 10);
  const top = parseInt(process.env.TOP || '20', 10);
  if (!Number.isInteger(days) || days < 0) throw new Error(`bad EMPTY_DAYS ${process.env.EMPTY_DAYS}`);
  try {
    await transaction(async (tx) => {
      await tx.query('SET TRANSACTION READ ONLY');
      await tx.query("SET LOCAL statement_timeout = '300s'");
      const q = (sql, params) => tx.query(sql, params);
      await ruleA(q, top);
      await ruleB(q, top, days);
      // Nothing to keep, and READ ONLY means nothing could be written anyway.
    });
  } finally {
    await closeDb();
  }
}

module.exports = { planRuleA };

if (require.main === module) main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
