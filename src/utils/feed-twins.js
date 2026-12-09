/**
 * Feed twins: a row a job FEED stored for a posting the board also crawls from the ATS itself.
 *
 * The feeds (simplify, liftmycv, jobhose, resumly, wonsulting) key their rows by their own job
 * id, so the posting they point at is stored a second time beside the row the ATS crawl wrote
 * (`<ats>_<posting id>`). The two disagree, and the feed is the one that is wrong:
 *
 *   - Propertyse "Marketing Project Coordinator": the Workable row says employment_type
 *     Contract, the liftmycv twin says nothing. FastApply searches with employment_type=
 *     full-time&include_unlabeled=true, so the labelled row was filtered out and the unlabeled
 *     twin was served — a Contract job applied to for a full-time-only candidate (2026-10-28).
 *   - AppLovin "Business Operations Analyst": the liftmycv row for Greenhouse posting
 *     4723320006 said "Palo Alto, CA, Toronto" (the feed merged two postings' offices); the
 *     Greenhouse row says "Palo Alto, CA". A Toronto search found the twin, and a candidate
 *     who wants Ottawa / Ontario / Toronto was applied to the Palo Alto posting.
 *
 * Measured 2026-10-29 on the live board: 125,622 live twin pairs on the same board, 8,758 where
 * the twin has no employment type and the ATS row has one, 12,291 where both have one and they
 * differ, 10,380 where the remote flag differs.
 *
 * The ATS row is authoritative and carries everything the twin does, so the twin is dropped:
 * from the search index by the Meili sync, at ingest by the demand crawler, and from Postgres by
 * scripts/retire-feed-twins.js for the rows already stored.
 *
 * Only ATSs whose posting URL carries the id the ATS crawl keys on are recognised; anything
 * else is never a twin. Both rows must also be on the same board (account / slug), so a
 * per-board id (BambooHR) cannot match another employer's posting.
 */

/**
 * ATSs whose posting ids are unique across every board, so a twin is found by id alone. Live,
 * 2026-11-25: Housecall Pro's "Manager, Inside Sales" (Greenhouse 4540960004, first published
 * 2022-06-03) was served through a feed row (#232924217) on the employer's own page with
 * ?gh_jid=, dated 2026-07-16, so it passed First Apply's 180-day window and was applied to. The
 * employer-page form was not recognised, so the twin stayed in the index beside its ATS row
 * (#337725973). Measured that day: 272 such live pairs, 230 with the twin dated later than the
 * posting, 78 hiding a posting older than 180 days.
 */
const GLOBAL_ID_ATS = new Set(['greenhouse']);

/** ats -> parse(URL) -> { board, id } | null. Ids are exactly what the adapter keys on. */
const PARSERS = {
  greenhouse(u) {
    if (!/(^|\.)greenhouse\.io$/.test(u.hostname)) {
      // An employer's own careers page with the Greenhouse posting id: Housecall Pro's
      // "housecallpro.com/careers/open-positions/?gh_jid=4540960004". The board is the host.
      const jid = u.searchParams.get('gh_jid');
      return /^\d+$/.test(jid || '') ? { board: u.hostname.replace(/^www\./, ''), id: jid } : null;
    }
    const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
    const id = u.searchParams.get('gh_jid') || (m && m[2]);
    return m && id ? { board: m[1], id } : null;
  },
  workable(u) {
    if (u.hostname !== 'apply.workable.com') return null;
    const m = u.pathname.match(/^\/([^/]+)\/j\/([0-9A-Za-z]+)/);
    return m ? { board: m[1], id: m[2] } : null;
  },
  lever(u) {
    if (!/^jobs\.(eu\.)?lever\.co$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
    return m ? { board: m[1], id: m[2] } : null;
  },
  ashby(u) {
    if (u.hostname !== 'jobs.ashbyhq.com') return null;
    const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
    return m ? { board: m[1], id: m[2] } : null;
  },
  smartrecruiters(u) {
    if (!/(^|\.)smartrecruiters\.com$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/([^/]+)\/(\d{6,})/);
    return m ? { board: m[1], id: m[2] } : null;
  },
  rippling(u) {
    if (u.hostname !== 'ats.rippling.com') return null;
    const m = u.pathname.match(/^\/([^/]+)\/jobs\/([0-9a-f-]{36})/i);
    return m ? { board: m[1], id: m[2] } : null;
  },
  // Workday: the board is the tenant (jj.wd5.myworkdayjobs.com, jj.myworkdayjobs.com, or
  // wd3.myworkdaysite.com/recruiting/jj/...). The id is what the adapter keys on when it reads the
  // link (jobIdOf: after the last underscore), and `full` is the whole requisition after the title
  // (Rexnord's ..._R26_01659-2 -> R26_01659-2). Two rows are one posting only when `full` agrees
  // too: the last segment alone joined R25_00719 with R26_00719, and _1207303 with _1207303-2
  // (a different posting of one requisition: "ASIC Front-end verification engineer" vs "FPGA
  // Development Engineer"). The site, locale and location segments differ between the crawler's
  // link and a feed's, so the URLs themselves never compare equal.
  workday(u) {
    const host = u.hostname.toLowerCase().match(/^([a-z0-9_-]+)\.(?:wd\d+\.)?(?:myworkdayjobs|myworkdaysite)\.com$/);
    if (!host) return null;
    let board = host[1];
    if (/^wd\d+$/.test(board)) {
      const r = u.pathname.match(/^\/recruiting\/([A-Za-z0-9_-]+)\//);
      if (!r) return null;
      board = r[1];
    }
    const m = u.pathname.match(/\/(?:job|details)\/(?:[^?#]*\/)?[^/_]*_([A-Za-z0-9][A-Za-z0-9_-]*?)\/?$/);
    if (!m || !/\d/.test(m[1])) return null;
    const full = m[1];
    return { board, id: full.slice(full.lastIndexOf('_') + 1), full };
  },
  bamboohr(u) {
    const sub = u.hostname.match(/^([^.]+)\.bamboohr\.com$/);
    const m = u.pathname.match(/\/careers\/(\d+)/);
    return sub && m ? { board: sub[1], id: m[1] } : null;
  },
};

/** The ATS posting a URL points at: { externalId, board } (board lower-cased), or null. */
function atsPostingKey(ats, url) {
  const parse = PARSERS[String(ats || '').toLowerCase()];
  if (!parse || !url) return null;
  let u;
  try { u = new URL(String(url).trim()); } catch { return null; }
  const hit = parse(u);
  if (!hit) return null;
  const key = { externalId: `${String(ats).toLowerCase()}_${hit.id}`, board: hit.board.toLowerCase() };
  if (hit.full) key.full = hit.full.toLowerCase();
  return key;
}

/**
 * A row the ATS crawl itself wrote: its external_id is `<ats>_<posting id>`, and when its URL
 * names a posting, that posting. A feed row the aggregator mapper filed under the ATS's prefix with
 * the feed's own id is no ATS row: NielsenIQ's "Sales Director, UK Government and Public Sector -
 * Remote" as smartrecruiters_72126619 (URL .../744000154045360-sales-director-...) beside the crawled
 * smartrecruiters_744000154045360, and Cornerstone's "Customer Service Representative" as
 * smartrecruiters_94103073 beside smartrecruiters_3743990016504586. Read as ATS rows, those twins
 * were never dropped, and they carried the feed's on-site where the crawl and SmartRecruiters say
 * remote (FastApply pref-match audit, 2026-12-04 12h).
 */
function isAtsRow(row) {
  const ats = String(row.ats || '').toLowerCase();
  const externalId = String(row.external_id || '');
  if (!ats || !externalId.startsWith(`${ats}_`)) return false;
  const key = atsPostingKey(ats, row.url);
  return !key || key.externalId.toLowerCase() === externalId.toLowerCase();
}

/**
 * Of `rows` (needing id, ats, external_id, url), the ones that are feed twins of a LIVE ATS row
 * on the same board. Returns Map(twin row id -> ATS row id). One indexed lookup on external_id
 * per call (jobs has UNIQUE(external_id, company_id)).
 */
async function findFeedTwins(rows, query) {
  const want = new Map(); // externalId -> [{ row, board }]
  for (const row of rows || []) {
    if (isAtsRow(row)) continue;
    const key = atsPostingKey(row.ats, row.url);
    if (!key) continue;
    if (!want.has(key.externalId)) want.set(key.externalId, []);
    want.get(key.externalId).push({ row, board: key.board, full: key.full });
  }
  const twins = new Map();
  if (!want.size) return twins;
  const { rows: direct } = await query(
    `SELECT id, ats, external_id, url FROM jobs
      WHERE external_id = ANY($1::text[]) AND removed_at IS NULL`,
    [[...want.keys()]]
  );
  for (const d of direct) {
    const dKey = atsPostingKey(d.ats, d.url);
    for (const { row, board, full } of want.get(d.external_id) || []) {
      if (row.id === d.id || String(row.ats).toLowerCase() !== String(d.ats).toLowerCase()) continue;
      // A Greenhouse posting id is one id across all of Greenhouse, so the board need not match:
      // the employer's page and the job-boards.greenhouse.io page are one posting.
      if (!GLOBAL_ID_ATS.has(String(d.ats).toLowerCase()) && (!dKey || dKey.board !== board)) continue;
      if (full && (!dKey || dKey.full !== full)) continue;   // Workday: the whole requisition, not its tail
      twins.set(row.id, d.id);
    }
  }
  return twins;
}

module.exports = { atsPostingKey, isAtsRow, findFeedTwins, PARSERS };
