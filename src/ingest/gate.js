/**
 * The ingest gate: decide, for every posting an aggregator hands us, whether it tells us anything
 * we do not already have. See docs/design/ingest-on-server.md.
 *
 * The rule (owner's decision, 2026-12-04): an aggregator is used to discover employer boards on
 * platforms we crawl. The jobs themselves always come from our own crawler reading the board.
 *
 *   board on a platform we crawl, already in production  -> 'skip'  (we have it)
 *   board on a platform we crawl, not in production      -> 'add'   (new board; the crawler takes its jobs)
 *   board production holds only as status='failed'        -> 'revive' (a fresh ad proves it posts again)
 *   anything else                                         -> 'leave' (platform we do not crawl, or no board)
 *
 * Nothing about the posting is stored. Production's boards are held in memory as a set of
 * "ats|lower(slug)" keys (~450k, refreshed hourly), so classifying costs no database round trip.
 * "Already in production" means any status: a board production marked inactive (a duplicate) or
 * unsupported is skipped, never re-added. The one exception is a board whose rows are all
 * 'failed' (none active): a live ad for it means the board posts again, so flush() sets it back to
 * 'active' and the crawler retries it, as the laptop's discover-boards-from-urls.js did.
 */
const { boardFromUrl } = require('../../scripts/lib/board-from-url');
const { isSupportedAts } = require('../utils/supported-ats');

const REFRESH_MS = 60 * 60 * 1000;

const keyOf = (ats, slug) => `${ats}|${String(slug).toLowerCase()}`;

// Boards that look parseable but are not crawlable accounts.
function notACrawlableBoard(board) {
  // Workable marketplace employers (jobs.workable.com/view/...): a pseudo-board keyed on the
  // employer name. The crawler excludes wjb_ slugs; the worker's marketplace walk collects them.
  if (board.ats === 'workable' && /^wjb_/.test(board.slug)) return 'workable marketplace (walked by the worker)';
  return null;
}

/**
 * Classify one posting. `board` may be passed when the source resolved it itself (e.g. Simplify,
 * whose links point at simplify.jobs, or a Nordic link resolved by nordic-resolve); otherwise it is
 * parsed from `url`, with `hint` (e.g. { teamtailorHost }) passed through to boardFromUrl.
 * haveBoard(ats, slug) is truthy when production holds the board; it returns the string 'revive'
 * when production holds it only as failed and no revive is queued for it yet.
 */
function classify({ url, company, board, hint }, haveBoard) {
  const b = board || (url ? boardFromUrl(url, { ...(hint || {}), company }) : null);
  if (!b || !b.ats || !b.slug) return { action: 'leave', reason: 'no board in the link' };
  if (!isSupportedAts(b.ats)) return { action: 'leave', reason: `platform not crawled: ${b.ats}`, board: b };
  const why = notACrawlableBoard(b);
  if (why) return { action: 'leave', reason: why, board: b };
  const have = haveBoard(b.ats, b.slug);
  if (have === 'revive') return { action: 'revive', reason: 'failed board posts again', board: b };
  if (have) return { action: 'skip', reason: 'board already in production', board: b };
  return { action: 'add', reason: 'new board', board: b };
}

class Gate {
  /**
   * @param {(sql: string, params?: any[]) => Promise<{rows: any[]}>} q  production query function
   * @param {{ source: string, now?: () => number }} opts
   */
  constructor(q, { source, now = Date.now } = {}) {
    if (!source) throw new Error('Gate needs a source name');
    this.q = q;
    this.source = source;
    this.now = now;
    this.keys = null;
    this.loadedAt = 0;
    this.pending = new Map(); // key -> board, to add on flush
    this.failed = new Map(); // key -> [company id], boards production holds only as status='failed'
    this.reviving = new Map(); // key -> [company id], to set back to active on flush
    // revive / revived counters are added the first time a revive happens.
    this.stats = { skip: 0, add: 0, leave: 0, added: 0 };
    this.leaveReasons = {};
  }

  async refresh(force = false) {
    if (!force && this.keys && this.now() - this.loadedAt < REFRESH_MS) return;
    const keys = new Set();
    const active = new Set();
    const failed = new Map();
    let last = 0;
    // Paged by id: the table is ~450k rows and production queries run under a statement timeout.
    for (;;) {
      const { rows } = await this.q(
        `SELECT id, ats, lower(ats_slug) AS slug, status FROM companies
          WHERE id > $1 AND ats IS NOT NULL AND ats_slug IS NOT NULL ORDER BY id LIMIT 50000`, [last]);
      if (!rows.length) break;
      for (const r of rows) {
        const k = keyOf(r.ats, r.slug);
        keys.add(k);
        if (r.status === 'active') active.add(k);
        else if (r.status === 'failed') (failed.get(k) || failed.set(k, []).get(k)).push(r.id);
      }
      last = rows[rows.length - 1].id;
    }
    // A board with an active row is crawled already, whatever its other (duplicate) rows say.
    for (const k of active) failed.delete(k);
    for (const k of this.reviving.keys()) failed.delete(k);
    this.keys = keys;
    this.failed = failed;
    this.loadedAt = this.now();
  }

  have(ats, slug) {
    const k = keyOf(ats, slug);
    if (this.failed.has(k) && !this.reviving.has(k)) return 'revive';
    return this.keys.has(k) || this.pending.has(k);
  }

  /** Classify a posting and queue a new board for adding. Call refresh() first. */
  async see(posting) {
    if (!this.keys) await this.refresh();
    const r = classify(posting, (ats, slug) => this.have(ats, slug));
    this.stats[r.action] = (this.stats[r.action] || 0) + 1;
    if (r.action === 'leave') this.leaveReasons[r.reason.split(':')[0]] = (this.leaveReasons[r.reason.split(':')[0]] || 0) + 1;
    if (r.action === 'add') this.pending.set(keyOf(r.board.ats, r.board.slug), { ...r.board, name: posting.company || null });
    if (r.action === 'revive') {
      const k = keyOf(r.board.ats, r.board.slug);
      this.reviving.set(k, this.failed.get(k));
    }
    return r;
  }

  /** How many boards are queued for the next flush (new + revived). */
  get queued() {
    return this.pending.size + this.reviving.size;
  }

  /**
   * Insert queued new boards into production and set queued failed boards back to active.
   * Returns how many rows were actually created; revived rows are counted in stats.revived.
   */
  async flush({ dryRun = false } = {}) {
    const boards = [...this.pending.values()];
    const revive = [...this.reviving.entries()];
    if (dryRun) {
      // Forget the failed state too, so a dry run counts each board's revive once.
      for (const [k] of revive) this.failed.delete(k);
      this.pending.clear(); this.reviving.clear();
      return 0;
    }
    if (revive.length) await this.revive(revive);
    if (!boards.length) return 0;
    let created = 0;
    for (let i = 0; i < boards.length; i += 500) {
      const chunk = boards.slice(i, i + 500);
      const { rows } = await this.q(
        `INSERT INTO companies (company_name, ats, ats_slug, career_url, domain, status, origin, created_at, updated_at)
         SELECT v.name, v.ats, v.slug, v.url, v.domain, 'active', $6, now(), now()
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS v(name, ats, slug, url, domain)
          WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.ats = v.ats AND lower(c.ats_slug) = lower(v.slug))
         ON CONFLICT (career_url) DO NOTHING
         RETURNING ats, ats_slug`,
        [chunk.map((b) => b.name || b.slug), chunk.map((b) => b.ats), chunk.map((b) => b.slug),
          chunk.map((b) => b.careerUrl), chunk.map((b) => b.domain || null), `ingest:${this.source}`]);
      created += rows.length;
    }
    for (const b of boards) this.keys.add(keyOf(b.ats, b.slug));
    this.pending.clear();
    this.stats.added += created;
    return created;
  }

  // Failed boards a fresh ad names: back to active, so the crawler takes them again. Only rows
  // still failed are touched, so a board production fixed or retired since the load is left alone.
  async revive(entries) {
    const ids = entries.flatMap(([, list]) => list);
    let revived = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const { rows } = await this.q(
        `UPDATE companies SET status = 'active', error_message = NULL, updated_at = now()
          WHERE id = ANY($1::bigint[]) AND status = 'failed'
         RETURNING id`, [ids.slice(i, i + 500)]);
      revived += rows.length;
    }
    for (const [k] of entries) { this.failed.delete(k); this.reviving.delete(k); }
    this.stats.revived = (this.stats.revived || 0) + revived;
    return revived;
  }
}

module.exports = { Gate, classify, keyOf };
