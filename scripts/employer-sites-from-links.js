#!/usr/bin/env node
'use strict';
/**
 * Employer websites from the web-graph links into our boards (scripts/cc-board-links.sh output),
 * picked by src/enrich/sites-from-links.js.
 *
 *   DATABASE_URL=... node scripts/employer-sites-from-links.js --write-targets FILE   # input for cc-board-links.sh
 *   DATABASE_URL=... node scripts/employer-sites-from-links.js --dir ~/agg-logs/cc-links [--apply] [--max-fanout 3]
 *   DATABASE_URL=... node scripts/employer-sites-from-links.js --dir ... --recheck [--apply]
 *
 * Dry run by default: counts, jobs covered and samples to review. --apply writes employers.domain
 * with domain_source 'cc_link' where the employer has no website or only a board-derived one
 * ('board'); the hourly employer pass keeps other sources, so it is not overwritten.
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { pickSite, fanout, unreverse, labelFitsName } = require('../src/enrich/sites-from-links');
const { isEmployerHost } = require('../src/enrich/board-page');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const tsv = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));

// Platforms that give every employer its own board host, so a host-level link names one employer.
const TENANT_HOST = /(\.myworkdayjobs\.com|\.oraclecloud\.com|\.icims\.com|\.taleo\.net|\.zohorecruit\.(?:com|eu|in|com\.au)|\.bamboohr\.com|\.eightfold\.ai)$/;

/** Reversed board hosts (com.myworkdayjobs.wd5.acme) of boards whose employer has no website yet. */
async function writeTargets(q, file) {
  const { rows } = await q(`
    SELECT c.career_url, nullif(e.domain, '') AS domain
      FROM (SELECT DISTINCT company_id FROM jobs WHERE removed_at IS NULL AND unverified_at IS NULL) v
      JOIN companies c ON c.id = v.company_id LEFT JOIN employers e ON e.id = c.employer_id`);
  const hosts = new Set();
  for (const r of rows) {
    if (r.domain && isEmployerHost(r.domain)) continue;
    let host; try { host = new URL(r.career_url).hostname.toLowerCase(); } catch { continue; }
    if (TENANT_HOST.test(host)) hosts.add(host.split('.').reverse().join('.'));
  }
  fs.writeFileSync(file, [...hosts].sort().join('\n') + '\n');
  return hosts.size;
}

async function main() {
  if (arg('write-targets')) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, statement_timeout: 900000 });
    try { console.log(`${await writeTargets((s, p) => pool.query(s, p), arg('write-targets'))} target hosts -> ${arg('write-targets')}`); }
    finally { await pool.end(); }
    return;
  }
  const dir = arg('dir');
  const apply = process.argv.includes('--apply');
  const targetHost = new Map(tsv(path.join(dir, 'target-ids.tsv')).map(([id, rev]) => [id, unreverse(rev)]));
  const fromHost = new Map(tsv(path.join(dir, 'from-hosts.tsv')).map(([id, rev]) => [id, unreverse(rev)]));
  const links = tsv(path.join(dir, 'edges.tsv')).map(([f, t]) => ({ from: fromHost.get(f), to: targetHost.get(t) })).filter((l) => l.from && l.to);
  const fan = fanout(links);
  const linkersOf = new Map();
  for (const l of links) { if (!linkersOf.has(l.to)) linkersOf.set(l.to, new Set()); linkersOf.get(l.to).add(l.from); }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, keepAlive: true, statement_timeout: 900000 });
  const q = (s, p) => pool.query(s, p);
  try {
    // --recheck: websites this step wrote earlier that the current name rule no longer accepts
    // (e.g. oregonstate.edu for Oregon Health & Science University). --apply clears them, so the
    // normal pass below can pick again under the current rule.
    if (process.argv.includes('--recheck')) {
      const { rows: cc } = await q(`SELECT id, coalesce(nullif(display_name, ''), name) AS name, domain FROM employers WHERE domain_source = 'cc_link'`);
      const bad = cc.filter((r) => !labelFitsName(String(r.domain).split('.')[0], r.name));
      console.log(JSON.stringify({ ccLink: cc.length, failNameRule: bad.length }));
      console.log('fail:', bad.slice(0, 40).map((r) => `${r.name} -> ${r.domain}`).join(' | '));
      if (apply && bad.length) {
        const r = await q(`UPDATE employers SET domain = NULL, domain_source = NULL, updated_at = now()
                            WHERE id = ANY($1::int[]) AND domain_source = 'cc_link'`, [bad.map((b) => b.id)]);
        console.log(`cleared ${r.rowCount}`);
      }
      return;
    }
    // Boards on those hosts with visible jobs, and their employer as the API shows it.
    const { rows } = await q(`
      SELECT c.id, c.career_url, c.employer_id, coalesce(nullif(e.display_name, ''), e.name, c.company_name) AS name,
             nullif(e.domain, '') AS domain, e.domain_source, v.n
        FROM (SELECT company_id, count(*) AS n FROM jobs WHERE removed_at IS NULL AND unverified_at IS NULL GROUP BY company_id) v
        JOIN companies c ON c.id = v.company_id JOIN employers e ON e.id = c.employer_id`);
    const byEmployer = new Map();
    for (const r of rows) {
      if (r.domain && isEmployerHost(r.domain)) continue;
      let host; try { host = new URL(r.career_url).hostname.toLowerCase(); } catch { continue; }
      if (!linkersOf.has(host)) continue;
      const e = byEmployer.get(r.employer_id) || { id: r.employer_id, name: r.name, hosts: new Set(), jobs: 0, source: r.domain_source };
      e.hosts.add(host); e.jobs += Number(r.n);
      byEmployer.set(r.employer_id, e);
    }
    const picks = [], careersOnly = [];
    let jobs = 0;
    for (const e of byEmployer.values()) {
      const linkers = [...e.hosts].flatMap((h) => [...(linkersOf.get(h) || [])]);
      const p = pickSite(linkers, e.name, fan, { maxFanout: Number(arg('max-fanout', 3)) });
      if (p?.website) { picks.push({ ...e, ...p }); jobs += e.jobs; } else if (p?.careersOnly) careersOnly.push({ ...e, reg: p.careersOnly });
    }
    picks.sort((a, b) => b.jobs - a.jobs);
    console.log(JSON.stringify({ links: links.length, boardsLinked: linkersOf.size, employersConsidered: byEmployer.size,
      websitesFound: picks.length, visibleJobsCovered: jobs, careersOnlyNotApplied: careersOnly.length }));
    console.log('top by jobs:', picks.slice(0, 25).map((p) => `${p.name} -> ${p.website} (${p.jobs})`).join(' | '));
    console.log('random sample:', picks.filter((_, i) => i % Math.max(1, Math.floor(picks.length / 25)) === 0).slice(0, 25).map((p) => `${p.name} -> ${p.website}`).join(' | '));
    console.log('careers-subdomain only (not applied):', careersOnly.slice(0, 12).map((p) => `${p.name} ~ ${p.reg}`).join(' | '));
    if (!apply) { console.log('dry run; pass --apply to write'); return; }
    for (let i = 0; i < picks.length; i += 2000) {
      const part = picks.slice(i, i + 2000);
      const r = await q(`UPDATE employers e SET domain = v.d, domain_source = 'cc_link', updated_at = now()
          FROM unnest($1::int[], $2::text[]) AS v(id, d)
         WHERE e.id = v.id AND (e.domain IS NULL OR e.domain_source = 'board')`, [part.map((p) => p.id), part.map((p) => p.website)]);
      console.log(`written ${Math.min(i + 2000, picks.length)}/${picks.length} (${r.rowCount} rows)`);
    }
  } finally { await pool.end(); }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
