#!/usr/bin/env node
/**
 * Local companion crawler — runs the SAME per-company sync the Heroku worker runs,
 * against the SAME Heroku Postgres, to add crawl throughput and fill jobs faster.
 *
 * Coordination with the Heroku worker (so we don't both crawl the same company):
 *   each loop atomically CLAIMS a batch of due companies with
 *   `... FOR UPDATE SKIP LOCKED` and bumps last_synced_at=NOW() in the same
 *   statement. Once claimed, that company is no longer "due", so the Heroku
 *   worker's findDueForSync skips it (and SKIP LOCKED stops two local batches
 *   colliding). Same ATS allowlist as the worker's findDueForSync.
 *
 * Reuses getAdapter + jobsRepo.syncForCompany so rows are byte-identical to a
 * normal worker sync (classification, dedup, 30-day freshness).
 *
 * Run:
 *   DATABASE_URL=$(heroku config:get DATABASE_URL -a fastapply-board) NODE_ENV=production \
 *     node scripts/crawl-companies-local.js
 * Env: CONCURRENCY (default 8), BATCH (default 40), STALE_MIN (default 60),
 *      ATS (comma list to override allowlist), ONCE=1 (drain due queue then exit).
 */
const { getAdapter } = require('../src/adapters');
const { discoveryMissOutcome } = require('../src/adapters/workday');
const { companiesRepo, jobsRepo } = require('../src/db');
const { query } = require('../src/db/connection');
const { extractSalary, extractWorkplaceType, extractEmploymentType } = require('../src/utils/extract');
const { stripHtml } = require('../src/utils/html');
const { classifyJob } = require('../src/utils/classify');
const sandboxGuard = require('../src/utils/sandbox-guard');
const proxy = require('../src/utils/proxy'); // rotating residential proxy (only active when IPROYAL_* env set — i.e. instance E)
const brightdata = require('../src/utils/brightdata-proxy'); // Web Unlocker (only active when BRIGHTDATA_PROXY=1 — i.e. workable)

// Mirror the Heroku worker's findDueForSync allowlist (the actively-synced ATS).
const DEFAULT_ATS = ['greenhouse', 'ashby', 'breezy', 'smartrecruiters', 'bamboohr', 'lever', 'workday', 'icims', 'oracle'];
const ATS = (process.env.ATS ? process.env.ATS.split(',') : DEFAULT_ATS).map(s => s.trim()).filter(Boolean);
const ORIGIN = process.env.ORIGIN || '';
const CLAIM_IDS_FROM = process.env.CLAIM_IDS_FROM || '';
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '8');
const BATCH = parseInt(process.env.BATCH || '40');
const STALE_MIN = parseInt(process.env.STALE_MIN || '60');
const SKIP_SLUG_LIKE = process.env.SKIP_SLUG_LIKE || ''; // SQL LIKE pattern of slugs to never claim
const FETCH_TIMEOUT = parseInt(process.env.FETCH_TIMEOUT || '60000');
const DELAY_MS = parseInt(process.env.DELAY_MS || '0'); // per-company delay to stay under ATS rate limits
const ONCE = process.env.ONCE === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { runPool } = require('../src/utils/rolling-pool');
const { boardMissOutcome, RETRY_MIN: BOARD_MISS_RETRY_MIN } = require('../src/utils/board-miss');

// A dead board / malformed slug (404, 400, gone) will never succeed — mark it
// 'failed' so it drops out of the queue instead of re-looping forever, once the miss has
// held for a week (src/utils/board-miss.js; one 404 can be an outage). Rate limits
// / timeouts / connection blips are transient — retry those soon.
//
// "could not discover config" is deliberately NOT here any more: one missed Workday discovery was
// retiring the tenant for good, and most of them were throttling, not dead boards (1,516 in 24h on
// 2026-09-27; 4 of 5 sampled were live). Discovery misses are counted instead — see below.
const isPermanentError = (msg) => /HTTP 40[04]\b|not found|no longer|invalid/i.test(msg || '');
const isDiscoveryMiss = (msg) => /could not discover config/i.test(msg || '');
// How long a Workday tenant waits after a discovery miss before it is tried again.
const DISCOVERY_RETRY_MIN = parseInt(process.env.DISCOVERY_RETRY_MIN || '360', 10);

const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('fetch timeout ' + label)), ms))]);

// Atomically claim up to BATCH due companies (and mark them synced so neither the
// Heroku worker nor another local batch re-grabs them).
async function claimBatch() {
  const inList = ATS.map(a => `'${a}'`).join(',');
  // SKIP_SLUG_LIKE excludes slugs that cannot possibly resolve, so a metered transport is
  // never spent discovering that. (The workable `wjb_` marketplace pseudo-slugs are excluded
  // unconditionally below; this is for any other pattern.)
  const skipClause = SKIP_SLUG_LIKE ? `AND ats_slug NOT LIKE '${SKIP_SLUG_LIKE.replace(/'/g, "''")}'` : '';
  // ORIGIN restricts the claim to boards one importer added (ORIGIN=jobgether), so a freshly
  // discovered batch can be crawled on its own without draining every stale board of those ATS.
  const originClause = (ORIGIN ? `AND origin = '${ORIGIN.replace(/'/g, "''")}'` : '')
    // CLAIM_IDS_FROM=<table> claims only boards whose id is in <table>.company_id — the boards a
    // discovery run added or reactivated, whatever their origin (discover-jobgether.js writes one).
    + (CLAIM_IDS_FROM ? ` AND id IN (SELECT company_id FROM ${CLAIM_IDS_FROM.replace(/[^a-z0-9_]/gi, '')} WHERE company_id IS NOT NULL)` : '');
  const { rows } = await query(
    `UPDATE companies SET last_synced_at = NOW()
       WHERE id IN (
         SELECT id FROM companies
          WHERE status = 'active' AND ats IS NOT NULL AND ats IN (${inList}) AND ats_slug IS NOT NULL
            -- Workable marketplace employers ("wjb_<id>") have no apply.workable.com account to
            -- fetch; the marketplace walk in render-worker keeps them. Claiming them would send
            -- Workable ~3,000 guaranteed 404s from a fresh IP, which is how the old one got blocked.
            AND NOT (ats = 'workable' AND ats_slug LIKE 'wjb\_%')
            ${skipClause} ${originClause}
            AND (last_synced_at IS NULL OR last_synced_at < NOW() - INTERVAL '${STALE_MIN} minutes')
          ORDER BY last_synced_at ASC NULLS FIRST
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED
       )
       RETURNING id, ats, ats_slug, career_url, error_message, company_name`
  );
  return rows;
}

async function crawlCompany(co) {
  // An ATS demo/sandbox tenant (FA-053): not an employer, so do not even request its board. Its
  // existing rows are left as they are (not touched, not retired) for the retire script. The
  // claim already bumped last_synced_at, so the board is not re-claimed until it is stale again.
  if (sandboxGuard.judgePosting({ ats: co.ats, slug: co.ats_slug, careerUrl: co.career_url }, { source: 'crawl-companies-local' }).reject) {
    return { jobs: 0, added: 0 };
  }
  const adapter = getAdapter(co.ats);
  // careerUrl lets the workday adapter use the pod/site already on the row; others ignore it.
  // An adapter that paces its own requests (workable) can hold a company until a block lifts, and
  // can need longer than FETCH_TIMEOUT for a big paged board; neither should read as a timeout.
  const opts = { careerUrl: co.career_url };
  if (adapter.wantsStoredState) {
    // UKG: the postings already holding text (so only new ones are read) and the name the row has.
    const { rows } = await query(
      'SELECT external_id FROM jobs WHERE company_id = ? AND removed_at IS NULL AND description IS NOT NULL',
      [co.id]
    );
    opts.describedIds = new Set(rows.map((r) => r.external_id));
    opts.companyName = co.company_name || null;
  }
  if (adapter.waitUntilReady) await adapter.waitUntilReady();
  const result = await withTimeout(adapter.fetchJobs(co.ats_slug, opts), adapter.fetchTimeoutMs || FETCH_TIMEOUT, co.ats);
  // A company that answers again has its error cleared — any error, not only a discovery miss (whose
  // count this also resets). Old transient errors ("Workable HTTP 403" from May, "Breezy HTTP 403")
  // otherwise stayed on rows that had crawled fine for months: on 2026-10-17, 59 of 67 Breezy rows
  // flagged 403 had been refreshed in the past day.
  if (co.error_message) {
    await query('UPDATE companies SET error_message = NULL WHERE id = ?', [co.id]).catch(() => {});
  }
  // The employer, when the adapter read one and the row has none. Only ever fills a blank (or slug) name: the
  // BullMQ sync (src/queues/sync.queue.js) writes the adapter's name unconditionally, but this
  // crawler wrote none at all, so UKG companies (whose crawl starts here) stayed nameless and every
  // posting read "Unknown Company" to FastApply. The companies trigger re-indexes the company's
  // jobs when the name changes; index_dirty_at is set here too for clarity.
  const metaName = result && result.meta && typeof result.meta.companyName === 'string' ? result.meta.companyName.trim() : '';
  // A name that is only the ATS slug is a placeholder too: BrassRing companies seeded by slug read
  // "25633/5439" (Infosys) to FastApply, which could not see two postings there as one employer.
  const slugName = !!co.company_name && co.company_name.trim() === String(co.ats_slug || '').trim();
  if (metaName && (!co.company_name || slugName) && metaName !== co.company_name) {
    await query(
      "UPDATE companies SET company_name = ?, index_dirty_at = NOW(), updated_at = NOW() WHERE id = ? AND (company_name IS NULL OR company_name = '' OR company_name = ats_slug)",
      [metaName.slice(0, 255), co.id]
    ).catch((e) => console.error(`company name write failed for ${co.id}: ${e.message}`));
  }
  const incoming = (result && (result.jobs || result)) || [];
  if (!incoming.length) return { jobs: 0, added: 0 };
  for (const job of incoming) {
    const plainDesc = job.description ? stripHtml(job.description) : null;
    if (!job.salary_min && plainDesc) {
      const s = extractSalary(plainDesc);
      if (s) { job.salary_min = s.min; job.salary_max = s.max; job.salary_currency = s.currency; job.salary_interval = s.interval; }
    }
    if (!job.workplace_type) job.workplace_type = extractWorkplaceType(job.title, job.location, plainDesc);
    if (!job.employment_type) job.employment_type = extractEmploymentType(job.title, plainDesc);
    const tags = classifyJob(job);
    job.is_remote = tags.is_remote; job.remote_worldwide = tags.remote_worldwide; job.experience_level = tags.experience_level;
  }
  // meta.capped means the adapter knows this set is short of the employer's real board (a paging
  // ceiling, a bounded sweep, a shard that errored). The absence counter must not read a
  // knowingly-truncated response as "these jobs are gone".
  const diff = await jobsRepo.syncForCompany(co.id, co.ats, incoming, {
    partial: result && result.meta ? result.meta.capped === true : false,
    // Already in hand from the claim: lets the sandbox guard skip its own lookup of the company.
    company: { ats_slug: co.ats_slug, career_url: co.career_url },
  });
  // syncForCompany doesn't bump last_synced_at; we already did at claim time.
  return { jobs: incoming.length, added: diff.added };
}

(async () => {
  // Route outbound fetch through rotating residential IPs (only when IPROYAL_* env
  // is set — instance E). Fresh IP per request defeats workable's per-IP block.
  const proxied = proxy.install();
  // Bright Data Web Unlocker, for hosts that block outright rather than rate-limit — workable
  // 429s every request from a plain residential IP, so rotating one is not enough. Opt-in via
  // BRIGHTDATA_PROXY=1 and scoped to BD_ROUTE_HOSTS, because it bills per request.
  const unlocked = brightdata.install();
  console.log(`Local companion crawler | ATS: ${ATS.join(',')} | concurrency ${CONCURRENCY} | batch ${BATCH} | ${ONCE ? 'drain-once' : 'continuous'}${proxied ? ' | PROXIED (rotating residential)' : ''}${unlocked ? ` | UNLOCKER (${brightdata.ROUTE_HOSTS.join(',')})` : ''}`);
  let totalCo = 0, totalAdded = 0, totalRemoved = 0, errors = 0, retired = 0, emptyRounds = 0;
  const t0 = Date.now();

  // A rolling pool (src/utils/rolling-pool.js): a slot that finishes takes the next company at
  // once, instead of the whole batch waiting for its slowest tenant.
  let lastReport = Date.now();
  await runPool({
    concurrency: CONCURRENCY,
    once: ONCE,
    claim: async () => {
      const rows = await claimBatch();
      if (rows.length) emptyRounds = 0;
      return rows;
    },
    onClaimError: async (e) => { console.error('claim failed:', e.message); await sleep(10000); },
    idle: async () => {
      emptyRounds++;
      if (emptyRounds % (5 * CONCURRENCY) === 1) console.log(`  queue drained — ${totalCo} companies crawled, +${totalAdded} jobs. idling 60s...`);
      await sleep(60000);
    },
    work: async (co) => {
      try { const r = await crawlCompany(co); totalCo++; totalAdded += r.added; }
      catch (e) {
        errors++; totalCo++;
        try {
          // When proxied, a 404/400 is unreliable (IP/geo-dependent), NOT proof the
          // company is dead — so never retire; just re-due and retry with a new IP.
          //
          // This must test EVERY proxy transport, not just IPRoyal. On 2026-08-08 the Bright
          // Data unlocker was wired in with PROXY_DISABLED=1, which made proxy.enabled false
          // and silently re-armed retirement behind a transport this guard exists to distrust
          // — 178 companies were retired in six minutes before it was caught.
          const direct = !proxy.enabled && !brightdata.enabled;
          if (isDiscoveryMiss(e.message)) {
            // Counted, not fatal: retire only after DISCOVERY_MISS_LIMIT misses in a row, and
            // space the retries so a throttled window cannot burn through them.
            const { retire, message } = discoveryMissOutcome(co.error_message, e.message);
            if (retire && direct) {
              await query("UPDATE companies SET status = 'failed', error_message = ?, updated_at = NOW() WHERE id = ?", [message, co.id]);
              retired++;
            } else {
              await query(`UPDATE companies SET error_message = ?, last_synced_at = NOW() + INTERVAL '${Math.max(0, DISCOVERY_RETRY_MIN - STALE_MIN)} minutes' WHERE id = ?`, [message, co.id]);
            }
          } else if (isPermanentError(e.message) && direct) {
            // Looks like a dead board / bad slug — but a platform outage looks the same for one
            // sync (BambooHR 2026-10-19..21 failed 18,610 live boards this way). Retire only once
            // the miss has held for a week; until then hold the board back and try again later.
            const { retire, message } = boardMissOutcome(co.error_message, e.message);
            if (retire) {
              await query("UPDATE companies SET status = 'failed', error_message = ?, updated_at = NOW() WHERE id = ?", [message, co.id]);
              retired++;
            } else {
              await query(`UPDATE companies SET error_message = ?, last_synced_at = NOW() + INTERVAL '${Math.max(0, BOARD_MISS_RETRY_MIN - STALE_MIN)} minutes' WHERE id = ?`, [message, co.id]);
            }
          } else {
            // transient (rate limit / timeout / drop) — re-due in ~10 min
            await query(`UPDATE companies SET last_synced_at = NOW() - INTERVAL '${Math.max(0, STALE_MIN - 10)} minutes' WHERE id = ?`, [co.id]);
          }
        } catch { /* ignore */ }
      }
      if (DELAY_MS) await sleep(DELAY_MS);
      if (Date.now() - lastReport > 5 * 60000) {
        lastReport = Date.now();
        const mins = ((Date.now() - t0) / 60000).toFixed(1);
        console.log(`  total companies ${totalCo} | jobs added ${totalAdded} | errors ${errors} | retired ${retired} | ${mins}m | ${(totalCo / Math.max(1, (Date.now() - t0) / 60000)).toFixed(0)}/min`);
      }
    },
  });
  console.log(`DONE: ${totalCo} companies | ${totalAdded} jobs added | ${errors} errors`);
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
