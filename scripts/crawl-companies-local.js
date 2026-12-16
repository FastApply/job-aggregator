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
const { getAdapter: getAdapterDefault } = require('../src/adapters');
const { discoveryMissOutcome } = require('../src/adapters/workday');
const { jobsRepo: jobsRepoDefault } = require('../src/db');
const { query: dbQuery } = require('../src/db/connection');
const query = dbQuery;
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
// A platform can cap how many of its boards run at once, and how many one claim takes
// (adapter.maxConcurrency / maxBatch). GoHire is one host that rate-limits per IP: its adapter sends
// every request through one 45 s queue, so 20 boards at once only made each wait ~15 min per
// request and time out (2026-12-15: two GoHire processes, 273 boards, a 24 h block). The smallest
// cap among this process's platforms applies, so give a capped platform its own CRAWL_LIST entry.
const ADAPTER_CAPS = ATS.map((a) => { try { return require('../src/adapters').getAdapter(a); } catch { return null; } }).filter(Boolean);
const capOf = (key) => Math.min(...ADAPTER_CAPS.map((a) => (Number.isFinite(a[key]) && a[key] > 0 ? a[key] : Infinity)));
const CONCURRENCY = Math.min(parseInt(process.env.CONCURRENCY || '8'), capOf('maxConcurrency'));
const BATCH = Math.min(parseInt(process.env.BATCH || '40'), capOf('maxBatch'));
const STALE_MIN = parseInt(process.env.STALE_MIN || '60');
const SKIP_SLUG_LIKE = process.env.SKIP_SLUG_LIKE || ''; // SQL LIKE pattern of slugs to never claim
const FETCH_TIMEOUT = parseInt(process.env.FETCH_TIMEOUT || '60000');
const DELAY_MS = parseInt(process.env.DELAY_MS || '0'); // per-company delay to stay under ATS rate limits
const ONCE = process.env.ONCE === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { runPool } = require('../src/utils/rolling-pool');
const { boardMissOutcome, isBoardMiss, RETRY_MIN: BOARD_MISS_RETRY_MIN } = require('../src/utils/board-miss');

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

// onTimeout lets the caller abort the abandoned fetch (an adapter that reads opts.signal stops
// firing requests instead of crawling on in the background for nobody).
const withTimeout = (p, ms, label, onTimeout) => {
  let timer;
  const t = new Promise((_, r) => { timer = setTimeout(() => { if (onTimeout) onTimeout(); r(new Error('fetch timeout ' + label)); }, ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};

/**
 * Crawl outcomes (migration 0007). Every crawl writes what really happened to the company row, in
 * ONE UPDATE: last_crawl_at, last_crawl_outcome, last_crawl_jobs, last_crawl_ok_at and
 * crawl_fail_streak. last_synced_at only says a board was CLAIMED; on 2026-12-04 5,373 active
 * Workday boards had been "synced" within two days and returned nothing, invisibly: a throttled
 * crawl recorded no error and an empty one cleared it.
 *
 *   ok        jobs returned, complete      ok_at = now, jobs = n, streak = 0
 *   partial   jobs returned, meta.capped   ok_at = now, jobs = n, streak = 0
 *   empty     no jobs                      jobs = 0, ok_at and streak untouched
 *   error:<c> thrown (classifyCrawlError)  streak + 1, jobs untouched
 */
function classifyCrawlError(message) {
  const m = String(message || '');
  if (/\b(?:429|503)\b|throttl|rate.?limit/i.test(m)) return 'throttled';
  if (/aborted due to timeout|timed out|ETIMEDOUT|fetch timeout|crawl aborted/i.test(m)) return 'timeout';
  if (isDiscoveryMiss(m)) return 'discovery_miss';
  if (isPermanentError(m) || isBoardMiss(m)) return 'board_miss';
  const http = /\bHTTP\s*(\d{3})\b/i.exec(m);
  if (http) return `http_${http[1]}`;
  return 'other';
}

// The outcome columns as one UPDATE, plus any other SET fragments the crawl needs (`extra`, with
// its own ? params, which follow the outcome's).
//
// empty_since (migration 0008) is the clock for removal rule B: when the board's current run of
// empty answers began. The first empty crawl starts it and later ones keep it (COALESCE); a crawl
// that returns jobs stops it; an error says nothing about the board's contents and leaves it.
function outcomeUpdate(id, kind, n = null, extra = null) {
  const set = ['last_crawl_at = NOW()', 'last_crawl_outcome = ?'];
  const params = [kind];
  if (kind === 'ok' || kind === 'partial') {
    set.push('last_crawl_ok_at = NOW()', 'last_crawl_jobs = ?', 'crawl_fail_streak = 0', 'empty_since = NULL');
    params.push(n);
  } else if (kind === 'empty') {
    set.push('last_crawl_jobs = 0', 'empty_since = COALESCE(empty_since, NOW())');
  } else if (/^error:/.test(kind)) {
    set.push('crawl_fail_streak = crawl_fail_streak + 1');
  } else {
    throw new Error(`unknown crawl outcome ${kind}`);
  }
  if (extra && extra.sql) { set.push(extra.sql); params.push(...(extra.params || [])); }
  params.push(id);
  return { sql: `UPDATE companies SET ${set.join(', ')} WHERE id = ?`, params };
}

// Throttled / timed-out boards back off instead of re-dueing every ten minutes: next claim after
// min(6h, 30min * 2^(streak-1)), streak counted after this failure (30m, 1h, 2h, 4h, 6h, 6h, ...).
const BACKOFF_BASE_MIN = 30;
const BACKOFF_MAX_MIN = 360;
function backoffMinutes(streak, { baseMin = BACKOFF_BASE_MIN, maxMin = BACKOFF_MAX_MIN } = {}) {
  const k = Math.max(1, Math.floor(Number(streak) || 1));
  return Math.min(maxMin, baseMin * 2 ** Math.min(k - 1, 30));
}

// A miss counter on the row ("(miss 2/5)", "(missing since ..., miss 3)") is what retires a board;
// a transient error in between must not overwrite it.
const carriesMissCount = (msg) => isBoardMiss(msg) || /\(miss \d+\/\d+\)/.test(msg || '');

/**
 * The one UPDATE for a crawl that threw: the retire / hold-back rules (unchanged) plus the outcome.
 * `direct` is false when a proxy transport is on, which never retires (see the caller).
 */
function errorUpdate(co, e, { direct, staleMin = STALE_MIN } = {}) {
  const cls = classifyCrawlError(e.message);
  const streak = (Number(co.crawl_fail_streak) || 0) + 1;
  let extra;
  let retire = false;
  if (isDiscoveryMiss(e.message)) {
    // Counted, not fatal: retire only after DISCOVERY_MISS_LIMIT misses in a row, and
    // space the retries so a throttled window cannot burn through them.
    const { retire: last, message } = discoveryMissOutcome(co.error_message, e.message);
    if (last && direct) {
      retire = true;
      extra = { sql: "status = 'failed', error_message = ?, updated_at = NOW()", params: [message] };
    } else {
      extra = { sql: `error_message = ?, last_synced_at = NOW() + INTERVAL '${Math.max(0, DISCOVERY_RETRY_MIN - staleMin)} minutes'`, params: [message] };
    }
  } else if (isPermanentError(e.message) && direct) {
    // Looks like a dead board / bad slug — but a platform outage looks the same for one
    // sync (BambooHR 2026-10-19..21 failed 18,610 live boards this way). Retire only once
    // the miss has held for a week; until then hold the board back and try again later.
    const { retire: last, message } = boardMissOutcome(co.error_message, e.message);
    if (last) {
      retire = true;
      extra = { sql: "status = 'failed', error_message = ?, updated_at = NOW()", params: [message] };
    } else {
      extra = { sql: `error_message = ?, last_synced_at = NOW() + INTERVAL '${Math.max(0, BOARD_MISS_RETRY_MIN - staleMin)} minutes'`, params: [message] };
    }
  } else {
    // Transient. The error is now written (it used to leave no trace), unless the row carries a
    // miss counter that this would reset.
    const message = carriesMissCount(co.error_message) ? co.error_message : String(e.message || 'unknown error').slice(0, 200);
    if (cls === 'throttled' || cls === 'timeout') {
      // Due again after backoffMinutes: claimBatch takes rows older than staleMin minutes.
      extra = { sql: "error_message = ?, last_synced_at = NOW() + (?::int * INTERVAL '1 minute')", params: [message, backoffMinutes(streak) - staleMin] };
    } else {
      // other transient (connection drop, 5xx) — re-due in ~10 min, as before
      extra = { sql: `error_message = ?, last_synced_at = NOW() - INTERVAL '${Math.max(0, staleMin - 10)} minutes'`, params: [message] };
    }
  }
  return { ...outcomeUpdate(co.id, `error:${cls}`, null, extra), retire, cls, streak };
}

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
       RETURNING id, ats, ats_slug, career_url, error_message, company_name, logo_url, crawl_fail_streak`
  );
  return rows;
}

// deps: test seam (query, getAdapter, jobsRepo); production passes nothing.

// Whether companies.canonical_id exists (migrations/0015). Checked once per process.
let canonicalColumn = null;
async function hasCanonicalColumn() {
  if (canonicalColumn === null) {
    const { rows } = await query(
      `SELECT count(*) AS n FROM information_schema.columns
        WHERE table_name = 'companies' AND column_name = 'canonical_id'`
    ).catch(() => ({ rows: [] }));
    canonicalColumn = Number(rows[0] && rows[0].n) > 0;
  }
  return canonicalColumn;
}

// A signed logo link (Azure SAS `se=`, or AWS `X-Amz-Date` + `X-Amz-Expires`) that stops working
// within this many days counts as due for a fresh one.
const LOGO_EXPIRY_MARGIN_DAYS = 14;
function logoExpiresSoon(url, now = Date.now()) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  let expires = null;
  const se = u.searchParams.get('se');
  if (se) expires = Date.parse(se);
  const amzDate = u.searchParams.get('X-Amz-Date');
  const amzFor = Number(u.searchParams.get('X-Amz-Expires'));
  if (amzDate && Number.isFinite(amzFor)) {
    const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    if (m) expires = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + amzFor * 1000;
  }
  return Number.isFinite(expires) && expires < now + LOGO_EXPIRY_MARGIN_DAYS * 86400000;
}

async function crawlCompany(co, deps = {}) {
  const query = deps.query || dbQuery;
  const getAdapter = deps.getAdapter || getAdapterDefault;
  const jobsRepo = deps.jobsRepo || jobsRepoDefault;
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
  // signal: aborted when FETCH_TIMEOUT gives up on the crawl, so an adapter that reads it (workday)
  // stops instead of crawling on in the background.
  const abort = new AbortController();
  const opts = { careerUrl: co.career_url, signal: abort.signal };
  if (adapter.wantsStoredState) {
    // The postings already stored live with text, so only new ones are read in full (UKG, Oracle,
    // Workday: a Workday posting in this set gets no detail request and comes back seen-only), and
    // the name the row has (UKG).
    // A merged board's postings are stored under its main board (migrations/0015). A database
    // without the column (a local copy not migrated yet) reads the board's own rows, as before.
    const { rows } = await query(
      (await hasCanonicalColumn())
        ? `SELECT external_id FROM jobs
            WHERE company_id = (SELECT coalesce(canonical_id, id) FROM companies WHERE id = ?)
              AND removed_at IS NULL AND description IS NOT NULL`
        : 'SELECT external_id FROM jobs WHERE company_id = ? AND removed_at IS NULL AND description IS NOT NULL',
      [co.id]
    );
    opts.describedIds = new Set(rows.map((r) => r.external_id));
    opts.companyName = co.company_name || null;
  }
  // A board-logo adapter may spend a request on the logo while the row still has none (trakstar
  // reads it from a posting page, which a crawl of only stored postings would not otherwise open).
  const logoDue = !co.logo_url || logoExpiresSoon(co.logo_url);
  if (adapter.boardLogo) opts.needsLogo = logoDue;
  if (adapter.waitUntilReady) await adapter.waitUntilReady();
  const result = await withTimeout(adapter.fetchJobs(co.ats_slug, opts), adapter.fetchTimeoutMs || FETCH_TIMEOUT, co.ats, () => abort.abort());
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
  // The employer's logo, from adapters that read it off the employer's own board (boardLogo). This
  // crawler wrote none before 2026-12-12, so the boards it alone crawls (deel, dover, join, ...)
  // showed no logo at all. Fills a blank, or replaces a signed link about to expire (HireHive signs
  // its logo links for 3 months); a lasting logo, such as one the logo scripts set, is kept. A link
  // that would itself expire within LOGO_EXPIRY_MARGIN_DAYS is not stored.
  const metaLogo = adapter.boardLogo && result && result.meta && typeof result.meta.logoUrl === 'string' ? result.meta.logoUrl.trim() : '';
  if (metaLogo && logoDue && metaLogo !== co.logo_url && /^https:\/\/[^\s"'<>]+$/.test(metaLogo) && metaLogo.length <= 2000 && !logoExpiresSoon(metaLogo)) {
    await query(
      "UPDATE companies SET logo_url = ?, index_dirty_at = NOW(), updated_at = NOW() WHERE id = ? AND (logo_url IS NULL OR logo_url = '' OR logo_url = ?)",
      [metaLogo, co.id, co.logo_url || '']
    ).catch((e) => console.error(`company logo write failed for ${co.id}: ${e.message}`));
  }
  const incoming = (result && (result.jobs || result)) || [];
  const partial = result && result.meta ? result.meta.capped === true : false;
  if (!incoming.length) {
    // An empty answer is recorded as such, and leaves error_message (and any miss count in it)
    // alone: an empty set is not proof the board is healthy.
    //
    // Removal rule B goes here (not built yet; it needs 7 days of empty_since data first): a board
    // whose answers have been empty since more than EMPTY_DAYS (7) ago, last outcome still 'empty',
    // has its remaining live jobs retired. syncForCompany never sees an empty set (rule A only
    // counts non-empty syncs), so these jobs are otherwise never removed. scripts/removal-dry-run.js
    // lists the candidates today.
    const u = outcomeUpdate(co.id, 'empty');
    await query(u.sql, u.params).catch((e) => console.error(`outcome write failed for ${co.id}: ${e.message}`));
    return { jobs: 0, added: 0, outcome: 'empty' };
  }
  // Seen-only records (Workday postings whose text is already stored) carry nothing to enrich:
  // syncForCompany only marks them seen.
  const seenOnly = incoming.reduce((n, j) => n + (j && j.seenOnly ? 1 : 0), 0);
  for (const job of incoming) {
    if (job && job.seenOnly) continue;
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
    partial,
    // Already in hand from the claim: lets the sandbox guard skip its own lookup of the company.
    company: { ats_slug: co.ats_slug, career_url: co.career_url },
  });
  // syncForCompany doesn't bump last_synced_at; we already did at claim time.
  //
  // A company that answers with jobs has its error cleared — any error, not only a discovery miss
  // (whose count this also resets). Old transient errors ("Workable HTTP 403" from May, "Breezy HTTP
  // 403") otherwise stayed on rows that had crawled fine for months: on 2026-10-17, 59 of 67 Breezy
  // rows flagged 403 had been refreshed in the past day. Same UPDATE as the outcome.
  const outcome = partial ? 'partial' : 'ok';
  const u = outcomeUpdate(co.id, outcome, incoming.length, co.error_message ? { sql: 'error_message = NULL' } : null);
  await query(u.sql, u.params).catch((e) => console.error(`outcome write failed for ${co.id}: ${e.message}`));
  return { jobs: incoming.length, added: diff.added, outcome, fetched: incoming.length - seenOnly, seenOnly };
}

async function main() {
  // Route outbound fetch through rotating residential IPs (only when IPROYAL_* env
  // is set — instance E). Fresh IP per request defeats workable's per-IP block.
  const proxied = proxy.install();
  // Bright Data Web Unlocker, for hosts that block outright rather than rate-limit — workable
  // 429s every request from a plain residential IP, so rotating one is not enough. Opt-in via
  // BRIGHTDATA_PROXY=1 and scoped to BD_ROUTE_HOSTS, because it bills per request.
  const unlocked = brightdata.install();
  console.log(`Local companion crawler | ATS: ${ATS.join(',')} | concurrency ${CONCURRENCY} | batch ${BATCH} | ${ONCE ? 'drain-once' : 'continuous'}${proxied ? ' | PROXIED (rotating residential)' : ''}${unlocked ? ` | UNLOCKER (${brightdata.ROUTE_HOSTS.join(',')})` : ''}`);
  let totalCo = 0, totalAdded = 0, totalRemoved = 0, errors = 0, retired = 0, emptyRounds = 0;
  // A platform that blocked us (GoHire: 24 h per IP) stays blocked across restarts: read the wait an
  // earlier process recorded, so this one does not spend a request finding out again.
  for (const ats of ATS) {
    let adapter; try { adapter = getAdapterDefault(ats); } catch { continue; }
    if (typeof adapter.restoreBlock !== 'function') continue;
    const { rows } = await query(
      `SELECT error_message FROM companies WHERE ats = ? AND last_crawl_outcome = 'error:throttled'
          AND last_crawl_at > NOW() - INTERVAL '2 days' ORDER BY last_crawl_at DESC LIMIT 1`, [ats]);
    const until = adapter.restoreBlock(rows[0] && rows[0].error_message);
    if (until) console.log(`  ${ats}: still blocked until ${new Date(until).toISOString()}; no requests until then`);
  }
  // Postings returned in full vs only marked seen (text already stored: no detail request).
  let totalFetched = 0, totalSeenOnly = 0;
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
      try {
        const r = await crawlCompany(co);
        totalCo++; totalAdded += r.added || 0;
        totalFetched += r.fetched || 0; totalSeenOnly += r.seenOnly || 0;
      }
      catch (e) {
        errors++; totalCo++;
        try {
          // When proxied, a 404/400 is unreliable (IP/geo-dependent), NOT proof the
          // company is dead — so never retire; just hold back and retry with a new IP.
          //
          // This must test EVERY proxy transport, not just IPRoyal. On 2026-08-08 the Bright
          // Data unlocker was wired in with PROXY_DISABLED=1, which made proxy.enabled false
          // and silently re-armed retirement behind a transport this guard exists to distrust
          // — 178 companies were retired in six minutes before it was caught.
          const direct = !proxy.enabled && !brightdata.enabled;
          const u = errorUpdate(co, e, { direct });
          await query(u.sql, u.params);
          if (u.retire) retired++;
        } catch (we) { console.error(`error write failed for ${co.id}: ${we.message}`); }
      }
      if (DELAY_MS) await sleep(DELAY_MS);
      if (Date.now() - lastReport > 5 * 60000) {
        lastReport = Date.now();
        const mins = ((Date.now() - t0) / 60000).toFixed(1);
        console.log(`  total companies ${totalCo} | jobs added ${totalAdded} | postings fetched ${totalFetched} | seen-only ${totalSeenOnly} | errors ${errors} | retired ${retired} | ${mins}m | ${(totalCo / Math.max(1, (Date.now() - t0) / 60000)).toFixed(0)}/min`);
      }
    },
  });
  console.log(`DONE: ${totalCo} companies | ${totalAdded} jobs added | ${totalFetched} postings fetched | ${totalSeenOnly} seen-only | ${errors} errors`);
  process.exit(0);
}

module.exports = { classifyCrawlError, outcomeUpdate, errorUpdate, backoffMinutes, crawlCompany, isPermanentError, isDiscoveryMiss, logoExpiresSoon };

// Required (by tests) it only exports; run as a script (or forked by render-worker.js) it crawls.
if (require.main === module) main().catch(e => { console.error('FATAL', e); process.exit(1); });
