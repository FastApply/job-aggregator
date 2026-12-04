// Recman board slug from a URL. The slug is the candidate-page host: the bare label for
// {label}.recman.page / .recman.io / .recman.no (all three serve the same board), or the full host
// for an employer's own domain that Recman serves (e.g. "www.iqjobb.se").
//
// apply.recman.{page,io,no}/job_post.php?id=N links name no board: Recman ad ids are global, and
// the redirect from job_post.php?id=N (without path=ams, which can send it to the employer's own
// non-Recman website) names the board. resolveRecmanBoard() does that one request.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';
const RECMAN_HOST = /^([a-z0-9][a-z0-9-]*)\.recman\.(?:page|io|no)$/i;
const NOT_BOARDS = new Set(['apply', 'www', 'cdn', 'api', 'auth', 'candidate', 'cp-analytics', 'app', 'help', 'support']);

function parse(url) {
  try { return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`); } catch { return null; }
}

/** The slug for a {label}.recman.* URL; null for apply.recman.* links and other hosts. */
function recmanBoard(url) {
  const u = parse(String(url || '').trim());
  if (!u) return null;
  const m = u.hostname.toLowerCase().match(RECMAN_HOST);
  if (!m || NOT_BOARDS.has(m[1])) return null;
  return m[1];
}

/** The ad id in an apply.recman.* job_post.php link or a /job/{id} candidate-page link. */
function recmanAdId(url) {
  const u = parse(String(url || '').trim());
  if (!u) return null;
  const q = u.searchParams.get('id');
  if (/job_post\.php$/i.test(u.pathname) && /^\d+$/.test(q || '')) return q;
  const p = u.pathname.match(/^\/job\/(\d+)/);
  return p ? p[1] : null;
}

/** The host a Recman candidate page answers on, or null when the page is not Recman's. */
async function isRecmanCandidateHost(host) {
  const res = await fetch(`https://${host}/jobs`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
  const html = await res.text();
  const org = (res.headers.getSetCookie?.() || []).some((c) => /^organisation=/.test(c));
  return org || (/name="csrf-token"/.test(html) && /ra-input-subscription-id/.test(html));
}

/**
 * The slug for any Recman URL, fetching once when the URL itself does not name the board.
 * Null when the ad id is unknown to Recman or the redirect leaves Recman for a non-Recman site.
 */
async function resolveRecmanBoard(url) {
  const direct = recmanBoard(url);
  if (direct) return direct;
  const id = recmanAdId(url);
  if (!id) return null;
  const res = await fetch(`https://apply.recman.page/job_post.php?id=${id}`, {
    headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  const loc = res.headers.get('location');
  if (!loc) return null; // 200 "not found" page: no such ad
  const target = parse(new URL(loc, 'https://apply.recman.page/').href);
  if (!target) return null;
  const board = recmanBoard(target.href);
  if (board) return board;
  const host = target.hostname.toLowerCase();
  return (await isRecmanCandidateHost(host).catch(() => false)) ? host : null;
}

module.exports = { recmanBoard, recmanAdId, resolveRecmanBoard };
