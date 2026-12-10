#!/usr/bin/env node
'use strict';
/**
 * Logos for employers we know the website of but show no logo for, read from their own homepage
 * (src/enrich/site-logo.js).
 *
 *   DATABASE_URL=... node scripts/logos-from-websites.js [--limit N] [--concurrency 8] [--out FILE] [--apply]
 *
 * Dry run by default: fetches and checks, writes every finding to --out (JSONL) and prints counts
 * and samples. --apply writes employers.logo_url with logo_source 'website' where the employer
 * still has no logo; the hourly employer pass only refreshes null/'board' sources, so it is kept.
 * The API shows a board's own logo first and the employer's otherwise.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');
const { siteLogo } = require('../src/enrich/site-logo');
const { isEmployerHost } = require('../src/enrich/board-page');
const { measureLogo } = require('../src/enrich/logo-light');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

async function main() {
  const apply = process.argv.includes('--apply');
  const out = arg('out', path.join(os.homedir(), 'agg-logs', 'logos-from-websites.jsonl'));
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, keepAlive: true, statement_timeout: 900000 });
  const q = (s, p) => pool.query(s, p);
  try {
    // Employers with a website and no logo anywhere (employer or any of its boards), busiest first.
    const { rows } = await q(`
      SELECT e.id, e.domain, coalesce(nullif(e.display_name, ''), e.name) AS name, sum(v.n)::int AS jobs
        FROM (SELECT company_id, count(*) AS n FROM jobs WHERE removed_at IS NULL AND unverified_at IS NULL GROUP BY company_id) v
        JOIN companies c ON c.id = v.company_id JOIN employers e ON e.id = c.employer_id
       WHERE nullif(e.domain, '') IS NOT NULL AND nullif(e.logo_url, '') IS NULL
       GROUP BY e.id HAVING bool_and(nullif(c.logo_url, '') IS NULL)
       ORDER BY jobs DESC`);
    const todo = rows.filter((r) => isEmployerHost(r.domain)).slice(0, Number(arg('limit', Infinity)));
    const done = new Map();
    if (fs.existsSync(out)) for (const l of fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(l); done.set(r.id, r); }
    console.log(`${todo.length} employers to check (${done.size} already checked in ${out})`);
    const isLight = (buf, type) => !!measureLogo(buf, type)?.light;
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const e = todo[i++];
        if (done.has(e.id)) continue;
        let found = null;
        try { found = await siteLogo(e.domain, { isLight }); } catch { /* unreachable site */ }
        const rec = { id: e.id, name: e.name, domain: e.domain, jobs: e.jobs, logo: found?.url || null, source: found?.source || null };
        fs.appendFileSync(out, JSON.stringify(rec) + '\n');
        done.set(e.id, rec);
        if (done.size % 500 === 0) console.log(`${done.size} checked`);
      }
    };
    await Promise.all(Array.from({ length: Number(arg('concurrency', 8)) }, worker));
    const results = todo.map((e) => done.get(e.id)).filter(Boolean);
    const hits = results.filter((r) => r.logo);
    const by = {};
    for (const h of hits) by[h.source] = (by[h.source] || 0) + 1;
    console.log(JSON.stringify({ checked: results.length, found: hits.length, visibleJobs: hits.reduce((s, h) => s + h.jobs, 0), bySource: by }));
    console.log('sample:', hits.filter((_, k) => k % Math.max(1, Math.floor(hits.length / 20)) === 0).slice(0, 20).map((h) => `${h.name} -> ${h.logo}`).join('\n  '));
    if (!apply) { console.log('dry run; pass --apply to write'); return; }
    for (let k = 0; k < hits.length; k += 2000) {
      const part = hits.slice(k, k + 2000);
      // Only while the employer still has the website the logo was read from: a website retracted
      // or replaced since the check must not leave its logo behind.
      const r = await q(`UPDATE employers e SET logo_url = v.l, logo_source = 'website', updated_at = now()
          FROM unnest($1::int[], $2::text[], $3::text[]) AS v(id, l, d)
         WHERE e.id = v.id AND e.domain = v.d AND nullif(e.logo_url, '') IS NULL`,
      [part.map((h) => h.id), part.map((h) => h.logo), part.map((h) => h.domain)]);
      console.log(`written ${Math.min(k + 2000, hits.length)}/${hits.length} (${r.rowCount} rows)`);
    }
  } finally { await pool.end(); }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
