/**
 * When an ingest source is due. Each source runs once per daily slot, which opens at `hour` UTC.
 * A source whose last success (ingest_source.last_ok_at) is before the most recent slot opened is
 * due, so a worker that was down at the slot catches up when it starts, and a restart after a
 * successful run does not rerun it. A source marked needs_login is never due: it waits for a
 * person to refresh the login and run it by hand (scripts/ingest-worker.js --once <source>).
 */

/** The start of the most recent daily slot at or before `now`. */
function slotStart(now, hour) {
  const d = new Date(now);
  d.setUTCHours(hour, 0, 0, 0);
  if (d.getTime() > new Date(now).getTime()) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

/** row: { state, last_ok_at } from ingest_source, or null for a source that never ran. */
function isDue(row, now, hour) {
  if (row && row.state === 'needs_login') return false;
  if (!row || !row.last_ok_at) return true;
  return new Date(row.last_ok_at).getTime() < slotStart(now, hour).getTime();
}

module.exports = { slotStart, isDue };
