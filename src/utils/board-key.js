/**
 * The key two company rows share when they are the same job board: "ats|lower(slug)".
 *
 * Legacy ReachMee is the exception. Its slug is the whole list URL
 * (web103.reachmee.com/ext/I003/1907/main?site=8&validator=..&lang=FI), and production holds many
 * of these boards with a "#loc=Town" tail, another lang= or a newer validator. The board is the
 * customer number and site, so that is the key (the rule the 2026-12-23 wave-4 import used by hand;
 * by slug text 147 of 273 board-pulled ReachMee boards would have been duplicates).
 */
function boardKey(ats, slug) {
  const s = String(slug == null ? '' : slug).toLowerCase();
  if (ats === 'reachmee') {
    const m = /\/ext\/[a-z0-9]+\/(\d+)\/(?:main|job)\?(?:[^#]*&)?site=(\d+)/.exec(s);
    if (m) return `reachmee|${m[1]}/site${m[2]}`;
  }
  return `${ats}|${s}`;
}

module.exports = { boardKey };
