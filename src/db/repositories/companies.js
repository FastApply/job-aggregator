const { query } = require('../connection');

const companiesRepo = {
  async findAll() {
    const { rows } = await query('SELECT * FROM companies ORDER BY id');
    return rows;
  },

  async findPending() {
    const { rows } = await query("SELECT * FROM companies WHERE status = 'pending' AND ats IS NULL");
    return rows;
  },

  async findActive() {
    const { rows } = await query("SELECT * FROM companies WHERE status = 'active'");
    return rows;
  },

  async findDueForSync() {
    // Round-robin by staleness: never-synced first, then oldest-synced.
    // Restricted to the ATS platforms where global remote roles concentrate
    // OR where we've manually seeded companies from external datasets:
    //   ashby, greenhouse, breezy, smartrecruiters — primary global remote feeds
    //   bamboohr                                    — seeded via Apify dataset imports
    //   lever, workday                              — re-enabled; both have healthy
    //                                                 APIs + large job inventories.
    //                                                 (workday/lever throttled via
    //                                                 ATS_MAX_CONCURRENT in sync.queue)
    //   icims                                        — enabled 2026-06-30: adapter works
    //                                                 (classic-portal scrape) but had never
    //                                                 been scheduled (oversight, not a pause),
    //                                                 leaving ~1k companies permanently empty.
    //                                                 Throttled via ATS_MAX_CONCURRENT.
    //   oracle                                       — re-enabled 2026-06-30: adapter is NOT
    //                                                 broken (verified: hcal.us2.CX_1001 -> 56
    //                                                 jobs, fa-ewgu...CX_2001 -> 538). The 0-jobs
    //                                                 state was just staleness — oracle hadn't
    //                                                 synced since 03-23, so its rows aged out of
    //                                                 the 90d window. 326/427 slugs are well-formed.
    //   taleo                                        — enabled 2026-08-04: 79 boards were
    //                                                 relabelled off the adapter-less alias
    //                                                 labels taleo_careersection/_selectminds
    //                                                 and each slug was verified live via
    //                                                 careersection/sitemap.jss before writing.
    //                                                 Without this they sit active-and-correct
    //                                                 but are never selected. Capped at 2 in
    //                                                 sync.queue: Taleo refuses under
    //                                                 concurrency and returns false negatives.
    //   jazzhr                                       — enabled 2026-08-04: adapter works, but
    //                                                 544 rows carried the slug "apply" — the
    //                                                 path segment of {board}.applytojob.com/apply
    //                                                 rather than the subdomain. JazzHR answers
    //                                                 HTTP 200 with an EMPTY widget for an unknown
    //                                                 client, so this never surfaced as a failure;
    //                                                 it just fetched nothing. Slugs rebuilt from
    //                                                 the career_url subdomain and each one
    //                                                 verified against the widget before writing.
    // Other platforms (workable, recruitee, pinpoint, personio, rippling, zoho,
    // comeet, paylocity) remain PAUSED — their existing rows stay in the DB
    // but no new sync cycles run. (workable 403-blocks direct API access.)
    // NOTE: 'oraclecloud' was the SAME platform under a different label. Its 448 active
    // rows were all stuck on the slug "hcmUI" (again a path segment) and had never been
    // crawled — there is no oraclecloud adapter. Migrated 2026-08-04 onto ats='oracle'
    // with "tenant.region" slugs (the adapter discovers siteNumber itself), so the label
    // no longer needs scheduling of its own.
    // Stale threshold: 60 min — job boards rarely update faster than hourly.
    //
    // PER-PLATFORM ROUND-ROBIN: rank each platform's due companies by staleness, then
    // interleave (oldest-of-each-platform first, then 2nd-oldest, ...). A pure global
    // "last_synced ASC NULLS FIRST" let one platform's backlog/NULL burst monopolize
    // the 1500-row fanout and starve the others (e.g. re-enabling workday added ~1.7k
    // NULLs that blocked greenhouse's 11k stale rows). Round-robin guarantees every
    // active platform gets a fair share of each fanout regardless of backlog size.
    const { rows } = await query(`
      SELECT id, ats, ats_slug FROM (
        SELECT id, ats, ats_slug, last_synced_at,
          ROW_NUMBER() OVER (PARTITION BY ats ORDER BY last_synced_at ASC NULLS FIRST) AS rn
        FROM companies
        WHERE status = 'active'
          AND ats IS NOT NULL
          AND ats IN ('ashby','greenhouse','breezy','smartrecruiters','bamboohr','lever','workday','icims','oracle','recruitee','zoho','successfactors','paylocity','jazzhr','taleo')
          AND (last_synced_at IS NULL OR last_synced_at < NOW() - INTERVAL '60 minutes')
      ) ranked
      ORDER BY rn, last_synced_at ASC NULLS FIRST
      LIMIT 1500
    `);
    return rows;
  },

  async findAllPaginated(limit = 100, offset = 0) {
    const { rows } = await query('SELECT * FROM companies ORDER BY id LIMIT ? OFFSET ?', [limit, offset]);
    return rows;
  },

  async countAll() {
    const { rows } = await query('SELECT COUNT(*) as count FROM companies');
    return parseInt(rows[0].count, 10);
  },

  async countActive() {
    const { rows } = await query("SELECT COUNT(*) as count FROM companies WHERE status = 'active'");
    return parseInt(rows[0].count, 10);
  },

  async findById(id) {
    const { rows } = await query('SELECT * FROM companies WHERE id = ?', [id]);
    return rows[0] || null;
  },

  async findByUrl(careerUrl) {
    const { rows } = await query('SELECT * FROM companies WHERE career_url = ?', [careerUrl]);
    return rows[0] || null;
  },

  async create({ careerUrl, domain }) {
    const { rowCount, lastId } = await query(
      'INSERT INTO companies (career_url, domain) VALUES (?, ?) ON CONFLICT(career_url) DO NOTHING',
      [careerUrl, domain]
    );
    if (rowCount === 0) return this.findByUrl(careerUrl);
    return this.findById(lastId);
  },

  async updateDiscovery(id, { ats, atsSlug }) {
    await query(
      `UPDATE companies SET ats = ?, ats_slug = ?, status = 'active',
       last_discovered_at = datetime('now'), updated_at = datetime('now'), error_message = NULL
       WHERE id = ?`,
      [ats, atsSlug, id]
    );
  },

  async updateMeta(id, { companyName, logoUrl }) {
    const sets = [];
    const params = [];
    if (companyName) { sets.push('company_name = ?'); params.push(companyName); }
    if (logoUrl) { sets.push('logo_url = ?'); params.push(logoUrl); }
    if (sets.length === 0) return;
    sets.push("updated_at = datetime('now')");
    params.push(id);
    await query(`UPDATE companies SET ${sets.join(', ')} WHERE id = ?`, params);
  },

  async markUnsupported(id) {
    await query(
      "UPDATE companies SET status = 'unsupported', last_discovered_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      [id]
    );
  },

  async markFailed(id, errorMessage) {
    await query(
      "UPDATE companies SET status = 'failed', error_message = ?, updated_at = datetime('now') WHERE id = ?",
      [errorMessage, id]
    );
  },

  // A miss that did not retire the board (src/utils/board-miss.js): keep it active, remember the
  // miss, and hold it back retryMin minutes. findDueForSync takes boards stale by 60 minutes, so
  // last_synced_at is set that far ahead of the retry time; without it a missed board stays the
  // oldest of its platform and leads every fanout, and an outage would crowd out healthy boards.
  async recordMiss(id, errorMessage, retryMin = 360) {
    const dueAt = new Date(Date.now() + (Math.max(60, retryMin) - 60) * 60000).toISOString();
    await query(
      "UPDATE companies SET error_message = ?, last_synced_at = ?, updated_at = datetime('now') WHERE id = ? AND status = 'active'",
      [errorMessage, dueAt, id]
    );
  },

  async updateLastSynced(id) {
    // A good sync ends any run of misses.
    await query(
      `UPDATE companies SET last_synced_at = datetime('now'), updated_at = datetime('now'),
         error_message = CASE WHEN error_message LIKE '%(missing since %' THEN NULL ELSE error_message END
       WHERE id = ?`,
      [id]
    );
  },

  async findByAtsAndSlug(ats, slug) {
    const { rows } = await query('SELECT * FROM companies WHERE ats = ? AND ats_slug = ?', [ats, slug]);
    return rows[0] || null;
  },

  async createFromCrawl({ ats, atsSlug, origin }) {
    const boardUrls = {
      greenhouse: `https://boards.greenhouse.io/${atsSlug}`,
      lever: `https://jobs.lever.co/${atsSlug}`,
      ashby: `https://jobs.ashbyhq.com/${atsSlug}`,
      workable: `https://apply.workable.com/${atsSlug}`,
      recruitee: `https://${atsSlug}.recruitee.com`,
      smartrecruiters: `https://careers.smartrecruiters.com/${atsSlug}`,
      rippling: `https://ats.rippling.com/${atsSlug}`,
      personio: `https://${atsSlug}.jobs.personio.de`,
      breezy: `https://${atsSlug}.breezy.hr`,
      jazzhr: `https://app.jazz.co/widgets/basic/create/${atsSlug}`,
      workday: `https://${atsSlug}.myworkdayjobs.com`,
      zoho: `https://${atsSlug}.zohorecruit.com/jobs/Careers`,
      icims: `https://careers.${atsSlug}.com`,
      oracle: `https://${atsSlug}.oraclecloud.com`,
      bamboohr: `https://${atsSlug}.bamboohr.com/careers`,
      taleo: `https://${atsSlug}.taleo.net`,
      pinpoint: `https://${atsSlug}.pinpointhq.com`,
      // atsSlug is the CSB career host (jobs.acme.com), or "<portal host>/<company id>" on the older portal.
      successfactors: (() => {
        const sf = require('../../adapters/successfactors');
        const portal = sf.legacyBoard(atsSlug);
        return portal ? sf.legacyCareerUrl(portal) : `https://${atsSlug}`;
      })(),
      careerplug: `https://${atsSlug}.careerplug.com/jobs`,
    };
    // Adapters added from 2026-12-08 name their own board URL (careerUrl), so the list above stops growing.
    let adapterUrl = null;
    try {
      const adapter = require('../../adapters').getAdapter(ats);
      if (typeof adapter.careerUrl === 'function') adapterUrl = adapter.careerUrl(atsSlug);
    } catch { /* unknown platform or a slug the adapter refuses: fall through */ }
    const careerUrl = boardUrls[ats] || adapterUrl || `https://${atsSlug}.com/careers`;
    let domain;
    try {
      const parsed = new URL(careerUrl);
      domain = parsed.hostname;
    } catch {
      domain = `${atsSlug}.com`;
    }

    const { rowCount, lastId } = await query(
      `INSERT INTO companies (career_url, domain, ats, ats_slug, status, origin, last_discovered_at)
       VALUES (?, ?, ?, ?, 'active', ?, datetime('now'))
       ON CONFLICT(career_url) DO NOTHING`,
      [careerUrl, domain, ats, atsSlug, origin || 'crawl']
    );
    if (rowCount === 0) return this.findByUrl(careerUrl);
    return this.findById(lastId);
  },
};

module.exports = companiesRepo;
