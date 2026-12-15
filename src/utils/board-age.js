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
 * BOARD_MAX_POSTED_DAYS=0 turns the cap off.
 */
const { parsePostedWindow } = require('./posted-window');

const DAY = 86400;

function maxPostedDays(env = process.env) {
  const n = parseInt(env.BOARD_MAX_POSTED_DAYS ?? '30', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The `posted` filter value to use: the caller's if it is at most the cap, else the cap. */
function capPosted(posted, env = process.env) {
  const days = maxPostedDays(env);
  if (!days) return posted;
  const p = parsePostedWindow(posted);
  return p && p.seconds <= days * DAY ? posted : `${days}d`;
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

module.exports = { maxPostedDays, capPosted, postedWithinSql, postedWithinFilter };
