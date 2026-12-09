#!/usr/bin/env node
/**
 * Replay a sample of already-pulled postings (local staging agg_raw) through the ingest gate
 * against production's real boards, WITHOUT writing anything. Stage 1's exit check: the
 * skip/add/leave shares must match what was measured when the design was agreed.
 *
 *   DATABASE_URL=<prod> LOCAL_URL=<staging> node scripts/ingest-replay.js [perSource=40000]
 */
const { Pool } = require('pg');
const { Gate } = require('../src/ingest/gate');

const PER = parseInt(process.argv[2] || '40000', 10);
const LOCAL = process.env.LOCAL_URL || 'postgres://codev@localhost:5432/jobs_local';
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL (production) is required'); process.exit(1); }

// Where each source's payload keeps the posting's link and the employer name.
const FIELDS = {
  aiapply: ["payload->>'url'", "payload->>'company_name'"],
  sprout: ["payload->>'postingUrl'", "payload->>'companyName'"],
  wonsulting: ["payload->>'apply_url'", "payload->>'company'"],
  liftmycv: ["payload->>'jobUrl'", "payload->>'companyName'"],
  jobloo: ["coalesce(payload->>'applyUrl', payload->>'hostedUrl')", "payload->>'company'"],
  trueup: ["payload->>'url'", "payload->>'company_name'"],
  resumly: ["payload->>'url'", "payload->>'organization_name'"],
  hirelayer: ["payload->>'url'", "payload->>'organization_name'"],
  platsbanken: ["payload->'application_details'->>'url'", "payload->'employer'->>'name'"],
  workable: ["payload->>'url'", "payload->'company'->>'title'"],
  thehub: ["coalesce(payload->>'applyUrl', payload->>'url')", "payload->>'company'"],
  trulyremotework: ["coalesce(payload->>'applyUrl', payload->>'url')", "payload->>'company'"],
};

(async () => {
  const prod = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ssl: { rejectUnauthorized: false } });
  const local = new Pool({ connectionString: LOCAL, max: 1 });
  const q = (sql, params) => prod.query(sql, params);
  const base = new Gate(q, { source: 'replay' });
  await base.refresh(true);
  console.log(`production boards loaded: ${base.keys.size.toLocaleString()}\n`);
  console.log('source            sampled     skip      add    leave   top leave reasons');
  for (const [source, [u, c]] of Object.entries(FIELDS)) {
    const { rows: [{ n }] } = await local.query('SELECT count(*)::bigint AS n FROM agg_raw WHERE source = $1', [source]);
    if (!Number(n)) continue;
    const pct = Math.min(100, Math.max(0.01, (PER / Number(n)) * 100));
    const { rows } = await local.query(`SELECT ${u} AS url, ${c} AS company FROM agg_raw TABLESAMPLE SYSTEM ($1) WHERE source = $2 LIMIT $3`, [pct, source, PER]);
    const g = new Gate(q, { source });
    g.keys = base.keys; g.loadedAt = Date.now(); // share the loaded set; nothing is flushed
    for (const r of rows) await g.see(r);
    await g.flush({ dryRun: true });
    const s = rows.length || 1;
    const f = (x) => `${((100 * x) / s).toFixed(1)}%`.padStart(7);
    const reasons = Object.entries(g.leaveReasons).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, v]) => `${k} ${((100 * v) / s).toFixed(0)}%`).join('; ');
    console.log(`${source.padEnd(16)} ${String(rows.length).padStart(8)}  ${f(g.stats.skip)}  ${f(g.stats.add)}  ${f(g.stats.leave)}   ${reasons}`);
  }
  await prod.end(); await local.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
