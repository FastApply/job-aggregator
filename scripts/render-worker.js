#!/usr/bin/env node
/**
 * Render background-worker entrypoint — the always-on replacement for the Heroku worker
 * ($50 Standard-2X  ->  $7 Render Starter). NO Redis / BullMQ.
 *
 * It covers exactly the gap the local Mac fleet does NOT: the four "sync-only" platforms
 * (workday, icims, oracle, successfactors), plus the worker's maintenance loops. The Macs
 * still crawl the other 9 platforms (the workable marketplace moved here 2026-09-28), so between this box and the
 * Macs, everything the Heroku worker did is covered — and the worker can be scaled to 0.
 *
 *   crawl    — forks scripts/crawl-companies-local.js (ATS=the 4), the SAME claim-and-crawl
 *              (FOR UPDATE SKIP LOCKED) loop the Macs use; auto-restarts if it exits.
 *   maintain — description + classification backfill, dead-job pruning, 90-day stale cleanup
 *              (copied verbatim from src/worker.js).
 *
 * Render config:  Build `npm ci`  ·  Start `node scripts/render-worker.js`  ·  env DATABASE_URL
 * Tune for the 512MB/low-CPU Starter via env: CRAWL_ATS, CONCURRENCY, BATCH, PG_POOL_MAX.
 */
// Keep demand-crawl's per-cycle memory small on the 512MB box (it shares the parent process
// with the maintenance loops). MUST be set before requiring demand-crawl, which reads these
// at module load. Smaller page/batch => fewer job objects in flight => no parent-heap OOM.
// 48, up from 12: 12 was sized for the 512MB Render box. On the VPS memory is not the limit, and
// with only LiftMyCV left (no 30s Jobhose timeouts) a demand takes seconds, not a minute.
process.env.DEMAND_BATCH = process.env.DEMAND_BATCH || '48';
process.env.DEMAND_PAGE_SIZE = process.env.DEMAND_PAGE_SIZE || '40';
process.env.DEMAND_MAX_TITLES = process.env.DEMAND_MAX_TITLES || '2';
process.env.DEMAND_MAX_LOCATIONS = process.env.DEMAND_MAX_LOCATIONS || '2';
const { fork } = require('child_process');
const path = require('path');
const logger = require('../src/logger');
const { backfillForAts, ATS_CONFIG } = require('../src/tasks/backfill-descriptions');
const { backfillClassifications } = require('../src/tasks/backfill-classifications');
const { pruneDeadJobs } = require('../src/tasks/dead-job-check');
const { cycle: runDemandCycle, ensureColumns: ensureDemandColumns } = require('../src/tasks/demand-crawl');
const { runHealthAlert } = require('./health-alert');
const { query, closeDb } = require('../src/db/connection');

const CRAWL_ATS = process.env.CRAWL_ATS || 'workday,icims,oracle,successfactors';

// --- crawl loop: fork the tested local crawler for the 4 sync-only platforms ---
let child = null;
let shuttingDown = false;
function startCrawler() {
  if (shuttingDown) return;
  child = fork(path.join(__dirname, 'crawl-companies-local.js'), [], {
    // Cap the child heap below what the container can give it, so a runaway tenant fails with a
    // clean V8 error + restart rather than a container SIGKILL. The REAL fix is low
    // concurrency/batch: the OOM was 4-way concurrency crawling 500-600-posting Workday tenants
    // (each posting carries full description HTML) — several 10MB job arrays in flight at once.
    // CONCURRENCY 2 + BATCH 8 keeps at most ~2 tenants' jobs resident and GCs between companies.
    //
    // 224 was sized for the 512MB Starter, where the parent's own maintenance loops left little
    // room. It does not follow the instance: measured 2026-09-22 the worker sat at 427MB of 512
    // and still SIGKILLed ~8x/day, each crash dropping the boards that child had in flight. On a
    // larger instance the cap has to move with it or the extra memory is simply unused — hence
    // CRAWL_HEAP_MB, set from Render env alongside the instance type (2GB box -> 1024).
    execArgv: [`--max-old-space-size=${parseInt(process.env.CRAWL_HEAP_MB || '224', 10)}`],
    env: {
      ...process.env,
      ATS: CRAWL_ATS,
      CONCURRENCY: process.env.CONCURRENCY || '2',
      BATCH: process.env.BATCH || '8',
      PG_POOL_MAX: process.env.PG_POOL_MAX || '2',
      DELAY_MS: process.env.DELAY_MS || '300',
      PROXY_DISABLED: '1', // all four crawl direct; never route through the metered proxy
    },
  });
  child.on('exit', (code, sig) => {
    child = null;
    if (shuttingDown) return;
    logger.warn({ code, sig }, 'crawler child exited — restarting in 5s');
    setTimeout(startCrawler, 5000);
  });
}

// --- maintenance loops (verbatim cadences from src/worker.js) ---
let descRunning = false;
async function runDescBackfill() {
  if (!descRunning) {
    descRunning = true;
    try {
      // Sequential per-platform (NOT the all-parallel backfillDescriptions) so the parent
      // process's memory stays bounded on the 512MB Starter: one platform's batch of HTML
      // descriptions in flight at a time, not ~15 platforms' worth at once. Batch/concurrency
      // capped for the same reason. Slower per cycle, but it loops every 5m and re-drains.
      let filled = 0;
      for (const [ats, cfg] of Object.entries(ATS_CONFIG)) {
        if (cfg.ownLoop) continue; // drained by runOwnDescLoop
        try {
          const r = await backfillForAts(ats, Math.min(cfg.batchSize, 40), Math.min(cfg.concurrency, 3));
          filled += r.filled;
        } catch (e) { logger.warn({ ats, err: e.message }, 'desc backfill (ats) error'); }
      }
      logger.info({ filled }, 'desc backfill cycle complete');
    } catch (e) { logger.error({ err: e.message }, 'desc backfill error'); }
    finally { descRunning = false; }
  }
  setTimeout(runDescBackfill, 5 * 60 * 1000);
}
// Platforms whose crawl stores no text drain in a loop each, back to back while rows remain:
// the shared cycle above gives a platform 40 rows every ~10 minutes. The adapter's own pacing
// sets the request rate. An empty or all-failed batch waits 10 minutes before the next.
async function runOwnDescLoop(ats, cfg) {
  let wait = 10 * 60 * 1000;
  try {
    const r = await backfillForAts(ats, cfg.batchSize, cfg.concurrency);
    if (r.selected) logger.info({ ats, ...r }, 'desc backfill (own loop) batch');
    if (r.filled + (r.na || 0) > 0) wait = 2000;
  } catch (e) { logger.warn({ ats, err: e.message }, 'desc backfill (own loop) error'); }
  setTimeout(() => runOwnDescLoop(ats, cfg), wait);
}
async function runClassify() {
  try { await backfillClassifications(); } catch (e) { logger.error({ err: e.message }, 'classification backfill error'); }
  setTimeout(runClassify, 60 * 1000);
}
async function runStaleCleanup() {
  // This was one unbounded `DELETE FROM jobs WHERE posted_at < NOW() - 90 days RETURNING id`.
  // On a 28GB table with 26 indexes that is an enormous single write, and it timed out every
  // run — which was the lucky outcome, because succeeding would have starved the API for as
  // long as it held. Deleting in bounded chunks keeps each statement short and leaves gaps for
  // user queries, and the loop still clears the same backlog, just across several passes.
  let total = 0;
  try {
    for (let i = 0; i < 20; i++) { // ceiling of 100k per cycle; the rest waits for the next one
      const { rows } = await query(
        `DELETE FROM jobs WHERE id IN (
           SELECT id FROM jobs
            -- Keyed on removed_at, NOT posted_at. posted_at is when the EMPLOYER first
            -- advertised the role, which says nothing about whether it is still open: a job
            -- posted in April and still listed today is live, and this deleted it. Measured
            -- 2026-09-12 against prod: the posted_at predicate matched ~150,600 rows that were
            -- NOT removed, ~150,000 of which the crawlers had seen on a real board within the
            -- last 7 days. It ran every 6 hours at up to 100k rows a cycle, so those jobs were
            -- hard-deleted, re-crawled, and hard-deleted again, forever -- with no removed_at
            -- trail, because this is the one DELETE in the system and it bypasses the
            -- soft-removal rule everything else obeys. greenhouse/platacard lost exactly its 88
            -- long-open roles this way, including a "Worldwide" posting still on the board.
            --
            -- A row is safe to purge only once it has ALREADY been retired and that retirement
            -- has aged: removed_at is set by the absence counter and the dead-job pruner, both
            -- of which require evidence the posting is gone. 7,948 prod rows qualify today and
            -- none has been seen in the last 7 days. Uses idx_jobs_removed_at as a range scan.
            WHERE removed_at IS NOT NULL AND removed_at < NOW() - INTERVAL '90 days'
            LIMIT 5000
         ) RETURNING id`
      );
      if (!rows.length) break;
      total += rows.length;
      // Hard DELETEs leave no row for the outbox trigger to mark, so without this the index
      // would keep serving jobs that no longer exist. Fire and forget — never fail the cleanup.
      require('../src/tasks/meili-sync').removeFromIndex(rows.map((r) => r.id)).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
    if (total) logger.info({ deleted: total }, 'stale job cleanup');
  } catch (e) { logger.error({ err: e.message, deleted: total }, 'stale job cleanup error'); }
  setTimeout(runStaleCleanup, 6 * 60 * 60 * 1000);
}
async function runDeadPrune() {
  // 400/hr against a ~2.7M eligible population is one full pass every 281 days, against a
  // recheckDays of 14 — measured 2026-08-06: 92% of live jobs had never been checked once, and
  // the batches that did run came back 28% dead. That backlog is dead postings served as live.
  //
  // The candidate SELECT is a sequential scan (cost ~694k, no usable index — `id % N` is not
  // sargable and the OR spans jobs and companies), and that cost is paid once per call whatever
  // the limit. So take more per call rather than calling more often: 3000 every 20 minutes is
  // ~9000/hr and a full pass in ~12 days, for roughly the same number of scans per hour.
  //
  // concurrency stays at 10 ON PURPOSE. checkUrl buffers each response twice (res.text() then
  // .toLowerCase()), so peak memory scales with concurrency, not with limit — the batch array
  // itself is only ~600KB at 3000 rows. This runs in the parent process, which shares the
  // 512MB Starter with the 224MB-capped crawler child; raising concurrency is what would put
  // that child's headroom at risk.
  //
  // Batches cannot overlap: the next timer is scheduled after the await, so a slow batch simply
  // delays the following one.
  // 5000 is now affordable: dropping the ORDER BY from the candidate query (see
  // dead-job-check.js) took it from a full scan-and-sort of the eligible population to a scan
  // that stops at LIMIT — 20,000 rows in 33s where 1,000 previously blew past 60s. At ~8s for
  // this batch there is ample headroom under the worker's ceiling.
  //
  // 5000 every 20 minutes is ~15,000/hr, versus the 400/hr that could not keep up with a 2.7M
  // backlog. Concurrency stays at 10: checkUrl buffers each body twice and this shares 512MB
  // with the 224MB-capped crawler child.
  //
  // Every id, no partition. This claimed the EVEN half while a local runner owned the ODD one,
  // and that runner's launch agent has been disabled since 2026-09-15. Sampled 2026-11-01: 0 of 2,285
  // odd-id live jobs checked in 14 days, 71% of even ones ever checked. The batch size is the
  // same, so outbound traffic is unchanged.
  try { const r = await pruneDeadJobs({ limit: 5000, concurrency: 10, tailDays: 30, recheckDays: 14 }); if (r.checked) logger.info(r, 'dead-job pruning'); }
  catch (e) { logger.error({ err: e.message }, 'dead-job pruning error'); }
  setTimeout(runDeadPrune, 20 * 60 * 1000);
}
// Demand-driven crawl (Phase 2): moved off the Mac to the cloud so home-network outages don't
// pause it. Runs IN this parent process (not a fork) — it's I/O-bound + low-memory (one API
// page at a time), cheaper than a second Node runtime on the 512MB box. Sources activate by
// env: LiftMyCV + jobhose need no key; Wonsulting needs WONSULTING_COOKIE; googledork a paid
// SERPER_API_KEY. A single crawl guard prevents overlap.
let demandRunning = false;
// Ship changed jobs into the search index. Driven by the index_dirty_at outbox column, so it
// picks up writes from every source — this worker, the local crawler fleet, and the one-off
// scripts. No-ops entirely when MEILI_HOST is unset.
//
// How often. Every Meilisearch indexing run on the 7.6M-document index costs ~50s whatever its size
// (measured 2026-10-07: 59 runs in an hour, ~230 docs each, the engine indexing 91% of the time).
// A 60s tick shipped a few hundred docs per run and kept the engine busy almost without pause, so
// searches competed with indexing for CPU: multi-role searches timed out, fell back to Postgres,
// and the search canary saw the endpoint unreachable. A 5-minute tick ships the same documents in a
// fifth of the runs. New and changed jobs reach search within ~5 minutes instead of ~1.
const MEILI_SYNC_INTERVAL_MS = parseInt(process.env.MEILI_SYNC_INTERVAL_MS || String(5 * 60 * 1000), 10);
let meiliSyncRunning = false;
async function runMeiliSync() {
  if (meiliSyncRunning) return;
  meiliSyncRunning = true;
  try {
    const { syncMeili } = require('../src/tasks/meili-sync');
    await syncMeili();
  } catch (e) {
    logger.error({ err: e.message }, 'meili sync');
  } finally {
    meiliSyncRunning = false;
    setTimeout(runMeiliSync, MEILI_SYNC_INTERVAL_MS);
  }
}

async function runDemandCrawl() {
  if (!demandRunning) {
    demandRunning = true;
    try { await runDemandCycle(); } catch (e) { logger.error({ err: e.message }, 'demand-crawl cycle error'); }
    finally { demandRunning = false; }
  }
  setTimeout(runDemandCrawl, 20 * 60 * 1000);
}

// Health alerting lives here rather than only in laptop cron, because the
// single most alert-worthy condition is the laptop being asleep — a monitor
// that sleeps with it cannot report it. A handful of COUNT queries an hour.
let healthRunning = false;
async function runHealthCheck() {
  if (!healthRunning) {
    healthRunning = true;
    try { await runHealthAlert(); }
    catch (e) { logger.error({ err: e.message }, 'health-alert error'); }
    finally { healthRunning = false; }
  }
  setTimeout(runHealthCheck, 60 * 60 * 1000);
}

// --- Workable marketplace: jobs.workable.com, ~170k postings, no per-company crawl ---
// Each ~hourly cycle: walk the newest 25 pages (500 jobs; ~3,000 are posted a day) to pick up new
// jobs, then look up ~550 older ones one by one and retire those Workable answers 410 for. All at
// the shared 6s pace the host's rate limit allows (see crawl-workable-marketplace.js). Ran on a Mac until 2026-09-28, writing to
// the local database, and the promotion that copied it here carried only NEW rows — so production
// never learned a job was still live or had closed. MARKETPLACE_WALK=0 turns it off.
async function runWorkableMarketplace() {
  if (shuttingDown) return;
  const { crawlWorkableMarketplace, verifyMarketplaceJobs } = require('../src/tasks/crawl-workable-marketplace');
  let backedOff = false;
  try {
    const walk = await crawlWorkableMarketplace({ maxPages: parseInt(process.env.MARKETPLACE_MAX_PAGES || '25', 10) });
    if (walk.rateLimited) backedOff = true;
    else ({ backedOff } = await verifyMarketplaceJobs());
  } catch (e) { logger.error({ err: e.message }, 'workable marketplace error'); }
  // Rate limited: give Workable a long break before the next cycle.
  const pauseMin = backedOff ? 60 : parseInt(process.env.MARKETPLACE_PAUSE_MIN || '5', 10);
  setTimeout(runWorkableMarketplace, pauseMin * 60 * 1000);
}

function shutdown(sig) {
  shuttingDown = true;
  logger.info({ sig }, 'render-worker shutting down');
  if (child) child.kill('SIGTERM');
  const force = setTimeout(() => process.exit(0), 12000);
  force.unref();
  closeDb().finally(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => logger.error({ err: err?.message }, 'unhandledRejection in render-worker'));

logger.info({ crawlAts: CRAWL_ATS }, 'render-worker starting — crawl 4 sync-only platforms + maintenance + demand-crawl (no Redis)');
startCrawler();
setTimeout(runDescBackfill, 5 * 60 * 1000);
for (const [ats, cfg] of Object.entries(ATS_CONFIG)) {
  if (cfg.ownLoop) setTimeout(() => runOwnDescLoop(ats, cfg), 6 * 60 * 1000);
}
setTimeout(runClassify, 2 * 60 * 1000);
setTimeout(runStaleCleanup, 5 * 60 * 1000);
async function runSearchCanaryLoop() {
  // src/tasks/search-canary.js — two-role queries against the deployed API, Telegram on failure.
  try { await require('../src/tasks/search-canary').runSearchCanary(); } catch (e) { logger.error({ err: e.message }, 'search canary error'); }
  setTimeout(runSearchCanaryLoop, 6 * 60 * 60 * 1000);
}
setTimeout(runSearchCanaryLoop, 3 * 60 * 1000);
setTimeout(runDeadPrune, 8 * 60 * 1000);
if (process.env.MARKETPLACE_WALK !== '0') setTimeout(runWorkableMarketplace, 4 * 60 * 1000);
setTimeout(runMeiliSync, 90 * 1000);
// demand-crawl: ensure its columns exist, then start the loop a bit after boot.
ensureDemandColumns().catch((e) => logger.warn({ err: e.message }, 'demand ensureColumns')).finally(() => setTimeout(runDemandCrawl, 6 * 60 * 1000));
// Late enough that a boot storm after an OOM restart does not run it repeatedly.
setTimeout(runHealthCheck, 12 * 60 * 1000);

// Boards named by newly imported job URLs (UKG, ADP, SilkRoad, Gem, Kula ...) that the crawler
// does not have yet: each is read once by its own adapter and seeded only if it has jobs. See
// src/tasks/seed-boards.js. The two-day window overlaps the daily cycle, and a re-run after a
// deploy is harmless (known boards are skipped before any request). BOARD_SEED=0 turns it off.
async function runBoardSeeding() {
  if (shuttingDown) return;
  try {
    await require('../src/tasks/seed-boards').seedBoardsFromRecentJobs({ days: parseInt(process.env.BOARD_SEED_DAYS || '2', 10) });
  } catch (e) { logger.error({ err: e.message }, 'board seeding error'); }
  setTimeout(runBoardSeeding, 24 * 60 * 60 * 1000);
}
if (process.env.BOARD_SEED !== '0') setTimeout(runBoardSeeding, 20 * 60 * 1000);

// Feed rows (Simplify, Wonsulting, LiftMyCV, Jobloo ...) take their job type and publish date
// from the posting's own ATS, within minutes of whichever script loaded them
// (src/tasks/feed-ats-facts.js). The same loop as src/worker.js, which this process does not
// run: without it only the upsert's keep-the-ATS-values rule and the hand-run backfill were live.
// Only rows first seen in the last 48 hours; FEED_ATS_FACTS=0 turns it off.
async function runFeedAtsFacts() {
  if (shuttingDown) return;
  try {
    await require('../src/tasks/feed-ats-facts').refreshFeedAtsFacts({ sinceHours: 48, limit: 200 });
  } catch (e) { logger.error({ err: e.message }, 'feed ATS facts error'); }
  setTimeout(runFeedAtsFacts, 5 * 60 * 1000);
}
if (process.env.FEED_ATS_FACTS !== '0') setTimeout(runFeedAtsFacts, 3 * 60 * 1000);

// Data-quality scoreboard (src/tasks/quality-report.js): once a day, from QUALITY_REPORT_HOUR (UTC)
// on, store today's metrics in quality_daily. "From" rather than "at": a worker that was down or
// restarting during that hour still stores the day (2026-12-09 was skipped by a deploy). Off unless the env is set, and a no-op until migration
// 0001_quality_daily has been applied. It reads every live job (~2 minutes on production), so it
// uses its own connection with no statement timeout rather than the pool's.
async function runQualityReport() {
  if (shuttingDown) return;
  const hour = parseInt(process.env.QUALITY_REPORT_HOUR, 10);
  if (new Date().getUTCHours() >= hour) {
    const { Client } = require('pg');
    const { computeMetrics, storeMetrics, hasRunToday } = require('../src/tasks/quality-report');
    const client = new Client({ connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false, application_name: 'quality-report' });
    try {
      await client.connect();
      await client.query('SET statement_timeout = 0');
      const q = (sql, params) => client.query(sql, params);
      const { rows: [t] } = await q(`SELECT to_regclass('quality_daily') IS NOT NULL AS ok`);
      if (!t.ok) logger.warn('quality report: quality_daily missing, apply migration 0001 first');
      else if (!(await hasRunToday(q))) {
        const m = await computeMetrics(q);
        await storeMetrics(q, m);
        logger.info({ metrics: m }, 'quality report stored');
      }
    } catch (e) { logger.error({ err: e.message }, 'quality report error'); }
    finally { await client.end().catch(() => {}); }
  }
  setTimeout(runQualityReport, 15 * 60 * 1000);
}
if (process.env.QUALITY_REPORT_HOUR) setTimeout(runQualityReport, 10 * 60 * 1000);

// Freshness, Phase 1.6 (src/tasks/mark-unverified.js): hide from search the live jobs no crawl has
// confirmed for UNVERIFIED_AFTER_DAYS, every platform (UNVERIFIED_EXEMPT_ATS exempts some). One pass, then the next an hour
// after it ends. Off unless UNVERIFIED_MARK=1, and a no-op until migration 0013 is applied. Its own
// connection without a statement timeout: a pass waits on the search outbox between chunks.
async function runMarkUnverified() {
  if (shuttingDown) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false, application_name: 'mark-unverified' });
  try {
    await client.connect();
    await client.query('SET statement_timeout = 0');
    const q = (sql, params) => client.query(sql, params);
    const { rows: [c] } = await q(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_name = 'jobs' AND column_name = 'unverified_at') AS ok`);
    if (!c.ok) logger.warn('mark-unverified: jobs.unverified_at missing, apply migration 0013 first');
    else {
      const t0 = Date.now();
      const r = await require('../src/tasks/mark-unverified').markUnverified(q, {
        log: (m) => logger.info(m), shouldStop: () => shuttingDown });
      logger.info({ ...r, minutes: Math.round((Date.now() - t0) / 60000) }, 'mark-unverified pass done');
    }
  } catch (e) { logger.error({ err: e.message }, 'mark-unverified error'); }
  finally { await client.end().catch(() => {}); }
  setTimeout(runMarkUnverified, 60 * 60 * 1000);
}
if (process.env.UNVERIFIED_MARK === '1') setTimeout(runMarkUnverified, 7 * 60 * 1000);

// Employer entity, Phase 2.2 (src/tasks/assign-employers.js): every board gets an employer, new
// boards within the hour. Off unless EMPLOYERS_ASSIGN=1, and a no-op until migration 0017 is applied.
async function runAssignEmployers() {
  if (shuttingDown) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false, application_name: 'assign-employers' });
  try {
    await client.connect();
    await client.query('SET statement_timeout = 0');
    const q = (sql, params) => client.query(sql, params);
    const { rows: [t] } = await q("SELECT to_regclass('employers') IS NOT NULL AS ok");
    if (!t.ok) logger.warn('assign-employers: employers table missing, apply migration 0017 first');
    else {
      const r = await require('../src/tasks/assign-employers').assignEmployers(q, { apply: true });
      logger.info(r, 'assign-employers pass done');
      // Phase 2.5b: boards whose employer name changed get their jobs re-indexed, paced on the
      // job outbox (src/tasks/reindex-employer-names.js). Off unless INDEX_EMPLOYER_NAMES=1.
      if (process.env.INDEX_EMPLOYER_NAMES === '1') {
        const { rows: [c] } = await q(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
                                         WHERE table_name = 'companies' AND column_name = 'indexed_name') AS ok`);
        if (!c.ok) logger.warn('reindex-employer-names: apply migration 0021 first');
        else {
          const t = await require('../src/tasks/reindex-employer-names').reindexEmployerNames(q, { apply: true,
            maxJobs: parseInt(process.env.INDEX_EMPLOYER_NAMES_MAX_JOBS || '300000', 10) });
          logger.info(t, 'reindex-employer-names pass done');
        }
      }
    }
  } catch (e) { logger.error({ err: e.message }, 'assign-employers error'); }
  finally { await client.end().catch(() => {}); }
  setTimeout(runAssignEmployers, 60 * 60 * 1000);
}
if (process.env.EMPLOYERS_ASSIGN === '1') setTimeout(runAssignEmployers, 9 * 60 * 1000);

// Phase 3 daily lane (src/tasks/enrich-new-jobs.js): new job descriptions are enriched by the LLM
// as they arrive, results stored, vocabulary grown and written to jobs. SPENDS MONEY, so it is off
// unless ENRICH_NEW_JOBS=1, and stops at ENRICH_DAILY_BUDGET_USD (default 20) counted from the
// database. Provider/model: LLM_PROVIDER (+ its key), ENRICH_MODEL (default qwen4-35b-a3b).
async function runEnrichNewJobs() {
  if (shuttingDown) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false, application_name: 'enrich-new-jobs' });
  try {
    await client.connect();
    await client.query('SET statement_timeout = 0');
    const q = (sql, params) => client.query(sql, params);
    const { rows: [t] } = await q(`SELECT to_regclass('description_enrichments') IS NOT NULL AS e,
      to_regclass('embedding_cache') IS NOT NULL AS c`);
    if (!t.e || !t.c) logger.warn('enrich-new-jobs: apply migrations 0022-0026 first');
    else {
      const { createLlmClient } = require('../src/llm/client');
      const { cachedEmbed } = require('../src/llm/embed-cache');
      const budget = Number(process.env.ENRICH_DAILY_BUDGET_USD || 20);
      const llm = createLlmClient({ budgetUsd: budget });
      // Embeddings for skill-name placement; OpenRouter serves them today (Alibaba: text-embedding-v4).
      let embed = null;
      try {
        const embedLlm = createLlmClient({ provider: process.env.EMBED_PROVIDER || 'openrouter', budgetUsd: 1 });
        embed = cachedEmbed(q, embedLlm, { model: process.env.EMBED_MODEL || 'qwen3-embedding-8b' });
      } catch (err) { logger.warn({ err: err.message }, 'enrich-new-jobs: no embedding provider, names resolve by label only'); }
      const r = await require('../src/tasks/enrich-new-jobs').enrichNewJobs(q, {
        llm, embed, model: process.env.ENRICH_MODEL || 'qwen4-35b-a3b', dailyBudgetUsd: budget,
        maxTexts: parseInt(process.env.ENRICH_MAX_TEXTS_PER_RUN || '2000', 10),
        chunk: parseInt(process.env.ENRICH_CHUNK_TEXTS || '1000', 10),
        log: (m) => logger.info(m),
      });
      logger.info(r, 'enrich-new-jobs pass done');
    }
  } catch (e) { logger.error({ err: e.message }, 'enrich-new-jobs error'); }
  finally { await client.end().catch(() => {}); }
  setTimeout(runEnrichNewJobs, 60 * 60 * 1000);
}
if (process.env.ENRICH_NEW_JOBS === '1') setTimeout(runEnrichNewJobs, 11 * 60 * 1000);

// One live row per posting, kept that way (Phase 2.1b): a crawl that finds a job a feed already
// holds, or a feed row for a job the crawler holds, makes a new pair every day (319 between two
// passes on 2026-12-08). Once a day: retire feed twins (src/tasks/retire-feed-twins.js), then
// Workday rows repeating a requisition on one board (src/tasks/requisition-dups.js). Both pace on
// the search outbox. Off unless DEDUPE_DAILY=1.
async function runDailyDedupe() {
  if (shuttingDown) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false, application_name: 'daily-dedupe' });
  try {
    await client.connect();
    await client.query('SET statement_timeout = 0');
    const q = (sql, params) => client.query(sql, params);
    const twins = await require('../src/tasks/retire-feed-twins').retireFeedTwins(q, { log: (m) => logger.debug(m) });
    logger.info({ candidates: twins.candidates, twins: twins.twins, retired: twins.retired, perAts: twins.perAts }, 'daily dedupe: feed twins');
    const reqs = await require('../src/tasks/requisition-dups').retireRequisitionDups(q, { apply: true, samples: 0, log: (m) => logger.debug(m) });
    logger.info({ postings: reqs.postings, retired: reqs.retired, kinds: reqs.kinds }, 'daily dedupe: workday requisitions');
  } catch (e) { logger.error({ err: e.message }, 'daily dedupe error'); }
  finally { await client.end().catch(() => {}); }
  setTimeout(runDailyDedupe, 24 * 60 * 60 * 1000);
}
if (process.env.DEDUPE_DAILY === '1') setTimeout(runDailyDedupe, 30 * 60 * 1000);
