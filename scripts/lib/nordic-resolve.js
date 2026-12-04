// Employer boards behind Visma Recruit, Recman, HR-Manager and Talentadore apply links.
//
// Visma's board comes from the ad itself: the Platsbanken employer's org number (hint.org), since
// Visma has no public per-employer list (see src/adapters/visma.js). The other three links carry a
// JOB id, so each is fetched once to find its employer; answers are cached in board_link_cache so
// a rerun over the same ads only resolves the new ones.
const { resolveRecmanBoard } = require('./recman-board');
const { resolveHrmanagerBoard } = require('./hrmanager-board');
const { resolveTalentadoreBoard } = require('./talentadore-board');

const VISMA = /^https?:\/\/(recruit\.visma\.com|hire\.vismatalent\.com)\/.*[?&]guidAssignment=/i;
const RECMAN = /^https?:\/\/[^/]*\.recman\.(page|io|no)\//i;
const HRMANAGER = /^https?:\/\/(candidate|api)\.hr-manager\.net\//i;
const TALENTADORE = /^https?:\/\/[a-z0-9-]+\.talentadore\.com\/(apply|positions)\//i;

/** Which of the four platforms a link is on, or null. */
function platformOf(url) {
  const u = String(url || '');
  if (VISMA.test(u)) return 'visma';
  if (RECMAN.test(u)) return 'recman';
  if (HRMANAGER.test(u)) return 'hrmanager';
  if (TALENTADORE.test(u)) return 'talentadore';
  return null;
}

/** The link with tracking parameters dropped, so the same ad from two feeds shares a cache row. */
function cacheKey(url) {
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
  return null;
}

/**
 * Resolve every link on the four platforms. ads: [{url, org?}]. Returns Map(url -> board|null).
 * q = (sql, params) => pool.query(...). Network answers (found or not) are cached; errors are not.
 */
async function resolveNordicBoards(ads, q, { delayMs = 300, concurrency = 4, log = console.log } = {}) {
  await q(`CREATE TABLE IF NOT EXISTS board_link_cache (url_key text PRIMARY KEY, ats text, slug text,
             career_url text, domain text, resolved_at timestamptz DEFAULT now())`);
  const out = new Map();
  const pending = new Map(); // cacheKey -> {platform, url}
  for (const a of ads) {
    const platform = platformOf(a.url);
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
        await q(`INSERT INTO board_link_cache (url_key, ats, slug, career_url, domain) VALUES ($1,$2,$3,$4,$5)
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

module.exports = { resolveNordicBoards, platformOf, cacheKey };
