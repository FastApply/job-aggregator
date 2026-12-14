#!/usr/bin/env node
'use strict';
/**
 * Hard-delete every job that is not live (removed_at set). Companies are kept.
 *
 * Product decision (2026-12-14): removed jobs serve no user and only occupy space (16.7M of ~23M
 * rows). Nothing else in this database references jobs.id (checked 2026-12-14); a job that comes
 * back on its board is simply inserted again by its crawl.
 *
 * A removed job still waiting in the search outbox (index_dirty_at set) is SKIPPED: meili-sync drops
 * it from the index only when it reads that row, and a DELETE never reaches search, so deleting it
 * first would leave it searchable for good. A later run picks those up.
 *
 *   node scripts/delete-removed-jobs.js                              # dry run: counts
 *   node scripts/delete-removed-jobs.js --apply --confirm=<db-host>  # delete, BATCH rows a statement
 *
 * Walks the primary key; resumable from CKPT (the last id done). Each batch re-checks removed_at and
 * index_dirty_at in the DELETE itself, so a job a crawl revived meanwhile is never deleted.
 * Env: DATABASE_URL, BATCH (5000), CKPT (file), PAUSE_MS (0).
 */
const fs = require('fs');
const { Pool } = require('pg');

const USAGE = 'usage: delete-removed-jobs.js [--apply --confirm=<db-host>]';
const BATCH = parseInt(process.env.BATCH || '5000', 10);
const PAUSE_MS = parseInt(process.env.PAUSE_MS || '0', 10);
const CKPT = process.env.CKPT || '';
const n = (v) => Number(v).toLocaleString();

function parseArgs(argv) {
  const o = { apply: false, confirm: null };
  for (const a of argv) {
    if (a === '--apply') o.apply = true;
    else if (a.startsWith('--confirm=')) o.confirm = a.slice('--confirm='.length).trim().toLowerCase();
    else throw new Error(`unknown argument "${a}"\n${USAGE}`);
  }
  if (o.confirm && !o.apply) throw new Error(`--confirm only goes with --apply\n${USAGE}`);
  return o;
}
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error(`DATABASE_URL is not set.\n${USAGE}`);
  const host = hostOf(url);
  if (opts.apply && opts.confirm !== host) throw new Error(`--apply needs --confirm=${host}   (this run would delete on ${host})`);
  const pool = new Pool({ connectionString: url, max: 1, ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : false });
  const q = (sql, p) => pool.query(sql, p);
  console.log(`database host: ${host}   mode: ${opts.apply ? 'APPLY (deleting, cannot be undone)' : 'dry run (read only)'}\n`);

  const { rows: [c] } = await q(`SELECT count(*) FILTER (WHERE removed_at IS NOT NULL) AS removed,
      count(*) FILTER (WHERE removed_at IS NOT NULL AND index_dirty_at IS NOT NULL) AS waiting,
      count(*) FILTER (WHERE removed_at IS NULL) AS live FROM jobs`);
  console.log(`live jobs (kept):                   ${n(c.live)}`);
  console.log(`removed jobs to delete:             ${n(Number(c.removed) - Number(c.waiting))}`);
  console.log(`removed, still queued for search:   ${n(c.waiting)}  (skipped this run)`);
  if (!opts.apply) { console.log(`\nDRY RUN: nothing deleted. To delete: --apply --confirm=${host}`); await pool.end(); return; }

  let last = 0;
  if (CKPT) try { last = Number(fs.readFileSync(CKPT, 'utf8')) || 0; } catch { /* fresh */ }
  let deleted = 0, batches = 0, retries = 0;
  const t0 = Date.now();
  for (;;) {
    const { rows } = await q(`SELECT id FROM jobs WHERE id > $1 AND removed_at IS NOT NULL AND index_dirty_at IS NULL
                               ORDER BY id LIMIT $2`, [last, BATCH]);
    if (!rows.length) break;
    const ids = rows.map((r) => r.id);
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await q(`DELETE FROM jobs WHERE id = ANY($1::bigint[]) AND removed_at IS NOT NULL AND index_dirty_at IS NULL`, [ids]);
        deleted += r.rowCount;
        break;
      } catch (e) {
        // A crawl touching the same rows: back off and retry the batch.
        if (attempt < 5 && /deadlock|lock timeout|could not serialize|statement timeout/i.test(e.message)) { retries++; await sleep(2000 * attempt); continue; }
        throw e;
      }
    }
    last = ids[ids.length - 1];
    if (CKPT) fs.writeFileSync(CKPT, String(last));
    if (++batches % 20 === 0) {
      const rate = deleted / ((Date.now() - t0) / 1000);
      process.stdout.write(`\r  deleted ${n(deleted)}   at id ${n(last)}   ${n(Math.round(rate))}/s   retries ${retries}      `);
    }
    if (PAUSE_MS) await sleep(PAUSE_MS);
  }
  console.log(`\n\nDeleted ${n(deleted)} removed jobs in ${Math.round((Date.now() - t0) / 60000)} min (${retries} retried batches).`);
  await pool.end();
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { parseArgs };
