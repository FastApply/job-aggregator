'use strict';
// The stored state crawl-companies-local hands an adapter that sets wantsStoredState, and its abort signal.

/** opts.describedIds (external_ids already stored live with text) as a Set; empty when not given. */
function describedSet(opts) {
  const d = opts && opts.describedIds;
  return d instanceof Set ? d : new Set(d || []);
}

/** Throws once the crawler has given up on this board, so the crawl does not go on in the background. */
function stopIfAborted(opts, name) {
  if (opts && opts.signal && opts.signal.aborted) throw new Error(`${name} crawl aborted (retry)`);
}

module.exports = { describedSet, stopIfAborted };
