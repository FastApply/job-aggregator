// Employer boards behind Visma Recruit, Recman, HR-Manager and Talentadore apply links.
//
// Visma's board comes from the ad itself: the Platsbanken employer's org number (hint.org), since
// Visma has no public per-employer list (see src/adapters/visma.js). The other three links carry a
// JOB id, so each is fetched once to find its employer; answers are cached in board_link_cache so
// a rerun over the same ads only resolves the new ones.
//
// board_link_cache is created by migrations/0006_board_link_cache.sql (production) and must exist
// before this runs; on a local staging database apply that file once with psql.
//
// Jobylon (opt-in, { jobylon: true }): emp.jobylon.com/jobs/{id} links carry a JOB id; the job page
// names the employer's numeric company id, which is the adapter's slug. The server-side ingest
// runner uses this; discover-boards-from-urls.js resolves Jobylon itself and leaves it off.
const { resolveRecmanBoard } = require('./recman-board');
const { resolveHrmanagerBoard } = require('./hrmanager-board');
const { resolveTalentadoreBoard } = require('./talentadore-board');

const VISMA = /^https?:\/\/(recruit\.visma\.com|hire\.vismatalent\.com)\/.*[?&]guidAssignment=/i;
const RECMAN = /^https?:\/\/[^/]*\.recman\.(page|io|no)\//i;
const HRMANAGER = /^https?:\/\/(candidate|api)\.hr-manager\.net\//i;
const TALENTADORE = /^https?:\/\/[a-z0-9-]+\.talentadore\.com\/(apply|positions)\//i;
const JOBYLON = /^https?:\/\/emp\.jobylon\.com\/(?:applications\/)?jobs\/(\d+)/i;
const UA = 'Mozilla/5.0';

/** Which of the platforms a link is on, or null. Jobylon only with { jobylon: true }. */
function platformOf(url, { jobylon = false } = {}) {
  const u = String(url || '');
  if (VISMA.test(u)) return 'visma';
  if (RECMAN.test(u)) return 'recman';
  if (HRMANAGER.test(u)) return 'hrmanager';
  if (TALENTADORE.test(u)) return 'talentadore';
  if (jobylon && JOBYLON.test(u)) return 'jobylon';
  return null;
}

/** The employer board behind a Jobylon job link: one fetch of the job page. */
async function resolveJobylonBoard(url, fetchImpl = fetch) {
  const id = (JOBYLON.exec(String(url || '')) || [])[1];
  if (!id) return null;
  const r = await fetchImpl(`https://emp.jobylon.com/jobs/${id}/`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) });
  if (r.status === 429 || r.status >= 500) throw new Error(`Jobylon HTTP ${r.status} (retry)`);
  const m = r.ok ? /companies\/(\d+)/.exec(await r.text()) : null;
  return m ? { ats: 'jobylon', slug: m[1], careerUrl: `https://emp.jobylon.com/companies/${m[1]}/`, domain: 'emp.jobylon.com' } : null;
}

/** The link with tracking parameters dropped, so the same ad from two feeds shares a cache row. */
function cacheKey(url) {
  const jy = JOBYLON.exec(String(url || ''));
  if (jy) return `https://emp.jobylon.com/jobs/${jy[1]}/`; // the title slug and apply path are cosmetic
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|TK$|ref$|path$|apply_only$|sub_id$|SkipAdvertisement$)/i.test(k)) u.searchParams.delete(k);
    return u.href;
  } catch { return String(url); }
}

function recmanBoardOf(slug) {
  const host = slug.includes('.') ? slug : `${slug}.recman.page`;
  return { ats: 'recman', slug, careerUrl: `https://${host}/jobs`, domain: host };
}

function hrmanagerBoardOf(slug) {
  const [alias, media] = slug.split(':');
  return { ats: 'hrmanager', slug,
    careerUrl: `https://api.hr-manager.net/jobportal.svc/${alias}/positionlist/json/${media ? `?mediaid=${media}` : ''}`,
    domain: 'api.hr-manager.net' };
}

function vismaBoardOf(org) {
  return { ats: 'visma', slug: org, careerUrl: `https://jobsearch.api.jobtechdev.se/search?employer=${org}`, domain: 'recruit.visma.com' };
}

async function resolveLive(platform, url) {
  if (platform === 'recman') { const s = await resolveRecmanBoard(url); return s ? recmanBoardOf(s) : null; }
  if (platform === 'hrmanager') { const r = await resolveHrmanagerBoard(url); return r?.slug ? hrmanagerBoardOf(r.slug) : null; }
  if (platform === 'talentadore') { const b = await resolveTalentadoreBoard(url); return b ? { ats: b.ats, slug: b.slug, careerUrl: b.careerUrl, domain: b.domain } : null; }
  if (platform === 'jobylon') return resolveJobylonBoard(url);
  return null;
}

/**
 * Resolve every link on the four platforms (five with { jobylon: true }). ads: [{url, org?}].
 * Returns Map(url -> board|null). q = (sql, params) => pool.query(...). Network answers (found or
 * not) are cached in board_link_cache; errors are not. { readOnly: true } reads the cache but
 * writes nothing to it (a dry run).
 */
async function resolveNordicBoards(ads, q, { delayMs = 300, concurrency = 4, log = console.log, jobylon = false, readOnly = false } = {}) {
  const out = new Map();
  const pending = new Map(); // cacheKey -> {platform, url}
  for (const a of ads) {
    const platform = platformOf(a.url, { jobylon });
    if (!platform) continue;
    if (platform === 'visma') {
      const org = String(a.org || '').replace(/\D/g, '');
      out.set(a.url, /^\d{10}$/.test(org) ? vismaBoardOf(org) : null);
      continue;
    }
    pending.set(cacheKey(a.url), { platform, url: a.url });
  }
  const keys = [...pending.keys()];
  const cached = new Map();
  for (let i = 0; i < keys.length; i += 5000) {
    const { rows } = await q(`SELECT url_key, ats, slug, career_url, domain FROM board_link_cache WHERE url_key = ANY($1)`, [keys.slice(i, i + 5000)]);
    for (const r of rows) cached.set(r.url_key, r.ats ? { ats: r.ats, slug: r.slug, careerUrl: r.career_url, domain: r.domain } : null);
  }
  const todo = keys.filter((k) => !cached.has(k));
  log(`nordic links: ${pending.size} to resolve, ${cached.size} cached, ${todo.length} fetching`);
  let done = 0; let errors = 0; let next = 0;
  // A few links at a time, each worker pausing between its own requests.
  const worker = async () => {
    while (next < todo.length) {
      const k = todo[next++];
      const { platform, url } = pending.get(k);
      try {
        const b = await resolveLive(platform, url);
        cached.set(k, b);
        if (!readOnly) await q(`INSERT INTO board_link_cache (url_key, ats, slug, career_url, domain) VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT (url_key) DO UPDATE SET ats=EXCLUDED.ats, slug=EXCLUDED.slug, career_url=EXCLUDED.career_url,
                 domain=EXCLUDED.domain, resolved_at=now()`, [k, b?.ats || null, b?.slug || null, b?.careerUrl || null, b?.domain || null]);
      } catch { errors++; }
      if (++done % 200 === 0) log(`  resolved ${done}/${todo.length} (${errors} errors)`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  log(`  resolved ${done}/${todo.length} (${errors} errors)`);
  for (const [k, { url }] of pending) out.set(url, cached.has(k) ? cached.get(k) : null);
  return out;
}

module.exports = { resolveNordicBoards, resolveJobylonBoard, platformOf, cacheKey };
