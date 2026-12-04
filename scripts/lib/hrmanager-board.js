// Map HR-Manager URLs to the hrmanager adapter slug ("<alias>" or "<alias>:<mediaId>").
//  - hrmanagerBoard(url): sync. Returns { slug } when the alias is in the URL (…?customer=<alias>,
//    api.hr-manager.net/jobportal.svc/<alias>/…), or { cid, projectId, mediaId, needsResolve: true }
//    for apply/advert URLs (ApplicationInit.aspx?cid=…&ProjectId=…&MediaId=…) that only carry the numeric cid.
//    Returns null for non-HR-Manager URLs.
//  - resolveHrmanagerBoard(url): async. cid -> alias via candidate.hr-manager.net/Login.aspx?cid=<cid>
//    (system link "ForgottenPassword.aspx?customer=<alias>"), then decides whether the MediaId must be kept:
//    if the job is not on the default ("homepage", MediaId=5) list but is on its media list, or the
//    homepage list has no real jobs at all, the slug becomes "<alias>:<mediaId>".
// Checked 2026-10-22.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const API = 'https://api.hr-manager.net/jobportal.svc';
const HOST_RE = /(^|\.)hr-manager\.net$/i;

function qp(u, name) {
  for (const [k, v] of u.searchParams) if (k.toLowerCase() === name.toLowerCase()) return v;
  return null;
}

function hrmanagerBoard(url) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    return null;
  }
  if (!HOST_RE.test(u.hostname)) return null;
  const apiAlias = u.pathname.match(/\/jobportal\.svc\/([A-Za-z0-9_.-]+)\//i);
  const mediaId = qp(u, 'MediaId') || qp(u, 'mediaid');
  const media = mediaId && /^\d+$/.test(mediaId) && mediaId !== '5' ? mediaId : null;
  if (apiAlias) return { slug: media ? `${apiAlias[1]}:${media}` : apiAlias[1] };
  const customer = qp(u, 'customer');
  if (customer && /^[A-Za-z0-9_.-]+$/.test(customer)) return { slug: customer };
  const cid = qp(u, 'cid');
  if (cid && /^\d+$/.test(cid)) {
    const projectId = qp(u, 'ProjectId');
    return { cid, projectId: projectId && /^\d+$/.test(projectId) ? projectId : null, mediaId: media, needsResolve: true };
  }
  return null;
}

async function get(url, accept) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(30000) });
  return { status: res.status, text: await res.text() };
}

// Many ads share an employer: one answer per cid and per list, per run.
const memo = new Map();
const once = (key, fn) => { if (!memo.has(key)) memo.set(key, fn().catch((e) => { memo.delete(key); throw e; })); return memo.get(key); };

async function aliasForCid(cid) {
  return once(`cid:${cid}`, () => aliasForCidLive(cid));
}

async function aliasForCidLive(cid) {
  const r = await get(`https://candidate.hr-manager.net/Login.aspx?cid=${cid}`, 'text/html');
  if (/CustomerUnavailable\.aspx|Invalid customer/i.test(r.text)) return null;
  const m =
    r.text.match(/ForgottenPassword\.aspx\?customer=([A-Za-z0-9_.-]+)/i) ||
    r.text.match(/Support\/Default\.aspx\?customer=([A-Za-z0-9_.-]+)/i);
  if (m) return m[1];
  if (r.status >= 500 || r.status === 429) throw new Error(`HR-Manager HTTP ${r.status} (retry)`);
  return null;
}

async function listIds(alias, mediaId) {
  return once(`list:${alias}:${mediaId || ''}`, () => listIdsLive(alias, mediaId));
}

async function listIdsLive(alias, mediaId) {
  const qs = new URLSearchParams({ take: '1000' });
  if (mediaId) qs.set('mediaid', mediaId);
  const r = await get(`${API}/${encodeURIComponent(alias)}/positionlist/json/?${qs}`, 'application/json');
  let body;
  try {
    body = JSON.parse(r.text);
  } catch {
    return null;
  }
  if (!body.TransactionStatus || body.TransactionStatus.StatusCode !== 0) return null;
  return body.Items.filter((i) => i.ProjectType !== 'OpenApplication').map((i) => String(i.Id));
}

async function resolveHrmanagerBoard(url) {
  const b = hrmanagerBoard(url);
  if (!b) return null;
  if (b.slug) return { slug: b.slug };
  const alias = await aliasForCid(b.cid);
  if (!alias) return null;
  if (!b.mediaId) return { slug: alias, cid: b.cid };
  const home = (await listIds(alias, null)) || [];
  if (b.projectId && home.includes(b.projectId)) return { slug: alias, cid: b.cid };
  const media = await listIds(alias, b.mediaId);
  if (media === null) return { slug: alias, cid: b.cid }; // media id unknown/retired
  const needMedia = (b.projectId && media.includes(b.projectId)) || home.length === 0 || media.some((id) => !home.includes(id));
  return { slug: needMedia ? `${alias}:${b.mediaId}` : alias, cid: b.cid };
}

module.exports = { hrmanagerBoard, resolveHrmanagerBoard, aliasForCid };
