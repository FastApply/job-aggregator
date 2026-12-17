/**
 * The board shows jobs posted within the last BOARD_MAX_POSTED_DAYS days (default 30), like most
 * job boards. Owner's decision 2026-12-15: "Most job boards show jobs posted within 1 month".
 *
 * "Posted" is the date the board shows and sorts by: posted_at when the source gives one, else
 * first_seen_at (the same COALESCE the posted filter and Meilisearch's posted_ts use). Measured
 * 2026-12-15: 6.56M jobs shown, 2.36M of them posted within 30 days; 91k of the jobs first found
 * that week had been posted over a year earlier, and sorted to the top as "new".
 *
 * Applied at query time, so a job leaves the board the day it turns 31 days old without any write,
 * and comes back if its source re-posts it. A caller's narrower window (24h, 7d) is kept; a wider or
 * missing one becomes the cap. Single job lookups (/api/jobs/:id) are not capped: old links work.
 *
 * Crawls keep to it too (owner, 2026-12-15: "crawl fresh jobs and keep fresh jobs"): a posting first
 * met when it is already older than the cap is not stored (postedTooOld; a posting already stored is
 * still updated, so its last_seen_at stays true), Workday reads no detail page for a posting listed
 * "Posted 30+ Days Ago" (workdayMinAgeDays), and the description backfill and the enrichment lane
 * spend only on jobs within the cap. Old rows are kept, never deleted: they are simply not shown.
 *
 * BOARD_MAX_POSTED_DAYS=0 turns the cap off everywhere.
 */
const { parsePostedWindow } = require('./posted-window');

const DAY = 86400;

function maxPostedDays(env = process.env) {
  const n = parseInt(env.BOARD_MAX_POSTED_DAYS ?? '30', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The widest window a caller may ask for explicitly (BOARD_REQUEST_MAX_POSTED_DAYS, default 180).
 * Owner, 2026-12-17: the board shows 30 days, but it must not cut FastApply's own window down:
 * First Apply asks for posted=180d (FIRST_APPLY_MAX_POSTING_AGE) and a user may pick "last 6 months".
 */
function requestMaxPostedDays(env = process.env) {
  const n = parseInt(env.BOARD_REQUEST_MAX_POSTED_DAYS ?? '180', 10);
  return Math.max(Number.isFinite(n) && n > 0 ? n : 0, maxPostedDays(env));
}

/**
 * The `posted` filter value to use. No window (or an unreadable one) gets the board's 30 days, so
 * the board and any caller that does not ask still see 30 days. A window the caller asked for is
 * kept up to requestMaxPostedDays (180 days); a wider one becomes that.
 */
function capPosted(posted, env = process.env) {
  const days = maxPostedDays(env);
  if (!days) return posted;
  const p = parsePostedWindow(posted);
  if (!p) return `${days}d`;
  const most = requestMaxPostedDays(env);
  return p.seconds <= most * DAY ? posted : `${most}d`;
}

/** SQL clause for "posted within the cap" on alias `a`, or null when the cap is off. */
function postedWithinSql(a, isPostgres, env = process.env) {
  const days = maxPostedDays(env);
  if (!days) return null;
  if (isPostgres) return `COALESCE(${a}.posted_at, ${a}.first_seen_at) >= NOW() - INTERVAL '${days} days'`;
  const t = `datetime('now', '-${days} days')`;
  return `(${a}.posted_at >= ${t} OR (${a}.posted_at IS NULL AND ${a}.first_seen_at >= ${t}))`;
}

/** Meilisearch filter for "posted within the cap", or null when the cap is off. */
function postedWithinFilter(nowSec = Math.floor(Date.now() / 1000), env = process.env) {
  const days = maxPostedDays(env);
  return days ? `posted_ts >= ${nowSec - days * DAY}` : null;
}

/** True when a posting's own date is older than the cap. A posting with no readable date never is. */
function postedTooOld(postedAt, now = Date.now(), env = process.env) {
  const days = maxPostedDays(env);
  if (!days || !postedAt) return false;
  const t = new Date(postedAt).getTime();
  return Number.isFinite(t) && t < now - days * DAY * 1000;
}

/** True when a posted date is more than a day in the future: a source error, not a date. */
function postedInFuture(postedAt, now = Date.now()) {
  if (!postedAt) return false;
  const t = new Date(postedAt).getTime();
  return Number.isFinite(t) && t > now + DAY * 1000;
}

/**
 * The least age in days a Workday list label allows: "Posted Today" 0, "Posted Yesterday" 1,
 * "Posted 5 Days Ago" 5, "Posted 30+ Days Ago" 31 (more than 30). null for anything else (another
 * language, a missing label), which is then read as before.
 */
function workdayMinAgeDays(postedOn) {
  const s = String(postedOn || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === 'posted today') return 0;
  if (s === 'posted yesterday') return 1;
  const m = s.match(/^posted (\d+)(\+)? days? ago$/);
  return m ? Number(m[1]) + (m[2] ? 1 : 0) : null;
}

/** True when a Workday listing is older than the cap by its label alone. */
function workdayListingTooOld(postedOn, env = process.env) {
  const days = maxPostedDays(env);
  const age = workdayMinAgeDays(postedOn);
  return !!days && age != null && age > days;
}

module.exports = {
  maxPostedDays, requestMaxPostedDays, capPosted, postedWithinSql, postedWithinFilter, postedTooOld, postedInFuture, workdayMinAgeDays, workdayListingTooOld,
};
