#!/usr/bin/env node
/**
 * Seed a fresh local database with the boards to crawl.
 *
 * WHY THIS EXISTS. The crawl fleet does not discover work on its own — claimBatch() in
 * crawl-companies-local.js selects from `companies`, so on an empty database all 28 crawlers
 * start, find nothing to claim, and idle forever looking exactly like they are working. The
 * companies list IS the seed; the jobs follow from it within hours.
 *
 * This is also why a teammate does not need a copy of our jobs table. 5M jobs is a ~450MB
 * snapshot that is stale the day it is made; the companies list is ~12MB and lets their fleet
 * fetch every one of those jobs itself, current, from the employers' own boards.
 *
 *   node scripts/seed-companies.js companies.csv.gz          # gzipped or plain CSV
 *   DATABASE_URL=postgres://me@localhost:5432/jobs_local node scripts/seed-companies.js seed.csv
 *
 * The CSV is the one scripts/export-companies-seed.sh writes. Re-running is safe: rows are keyed
 * on career_url, which carries the UNIQUE constraint, so an existing board is left alone.
 *
 * Env: DATABASE_URL (default local jobs_local), BATCH (default 1000), ACTIVE_ONLY=0 to include
 * boards that were retired on the source machine.
 */
const fs = require('fs');
const zlib = require('zlib');
const readline = require('readline');
const { Pool } = require('pg');

const FILE = process.argv[2];
const DB = process.env.DATABASE_URL || 'postgres://codev@localhost:5432/jobs_local';
const BATCH = parseInt(process.env.BATCH || '1000', 10);
const ACTIVE_ONLY = process.env.ACTIVE_ONLY !== '0';

if (!FILE) {
  console.error('Usage: node scripts/seed-companies.js <companies.csv[.gz]>');
  process.exit(1);
}

/** Minimal RFC4180 line parser: company names carry commas and quotes. */
function parseLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') { if (line[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(field); field = ''; }
    else field += c;
  }
  out.push(field);
  return out;
}

(async () => {
  const pool = new Pool({ connectionString: DB, max: 2 });
  const stream = FILE.endsWith('.gz')
    ? fs.createReadStream(FILE).pipe(zlib.createGunzip())
    : fs.createReadStream(FILE);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let header = null;
  let rows = [];
  let read = 0;
  let inserted = 0;

  // last_synced_at stays NULL on purpose: the claim query orders NULLS FIRST, so a freshly
  // seeded board is crawled before anything else rather than waiting out a staleness window.
  async function flush() {
    if (!rows.length) return;
    const values = [];
    const params = [];
    rows.forEach((r, i) => {
      const b = i * 7;
      values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},NULL,NOW(),NOW())`);
      params.push(r.company_name || r.ats_slug, r.ats, r.ats_slug, r.career_url, r.domain,
        ACTIVE_ONLY ? 'active' : (r.status || 'active'), 'seed_import');
    });
    const res = await pool.query(
      `INSERT INTO companies (company_name, ats, ats_slug, career_url, domain, status, origin,
                              last_synced_at, created_at, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (career_url) DO NOTHING`, params);
    inserted += res.rowCount;
    rows = [];
  }

  for await (const line of rl) {
    if (!line.trim()) continue;
    const cols = parseLine(line);
    if (!header) { header = cols.map((h) => h.trim()); continue; }
    const r = Object.fromEntries(header.map((h, i) => [h, cols[i]]));
    read++;
    if (!r.career_url || !r.ats || !r.ats_slug) continue;          // uncrawlable without all three
    if (ACTIVE_ONLY && r.status && r.status !== 'active') continue;
    rows.push(r);
    if (rows.length >= BATCH) {
      await flush();
      if (inserted % 20000 < BATCH) process.stdout.write(`\r  seeded ${inserted.toLocaleString()} boards…`);
    }
  }
  await flush();

  const { rows: [count] } = await pool.query(
    "SELECT count(*) AS n FROM companies WHERE status='active' AND ats_slug IS NOT NULL");
  console.log(`\r  read ${read.toLocaleString()} rows | inserted ${inserted.toLocaleString()} new boards`);
  console.log(`  crawlable boards in this database now: ${Number(count.n).toLocaleString()}`);
  console.log('\nNext: bash scripts/launch-clone-localdb.sh');
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
