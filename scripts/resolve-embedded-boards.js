#!/usr/bin/env node
'use strict';
/**
 * Find the employer's board for postings whose link does not name it.
 *
 * map-aggregators-local.js reads a board out of the posting URL (boards.greenhouse.io/acme). Many
 * postings sit on a platform we crawl but link somewhere the board cannot be read from: the
 * employer's own website (10pearls.com/careers/?gh_jid=...), a bare job number
 * (recruiting.paylocity.com/Recruiting/Jobs/Details/4755543), or SAP's older career portal. The
 * mapper files them under 'direct' and drops them. Tsenta and HireLayer say which platform each
 * posting is on, so the board can be worked out and checked:
 *
 *   teamtailor, recruitee   the employer's own careers host IS the board (both adapters read a custom
 *                           domain); checked by reading its feed.
 *   successfactors          a Career Site Builder site: the host is the board, checked by its sitemap.
 *                           The older portal (career5.successfactors.eu/career?company=X): the board
 *                           is "<portal host>/<company id>", checked by its XML job feed. Many
 *                           employers have both, and the site's jobs are the portal's jobs under
 *                           other links, so a portal is left out when a site we have (or have just
 *                           resolved) belongs to the same company id: the site says so itself.
 *   greenhouse              the link carries the job id (gh_jid). The board name is read from the
 *                           employer's page, or guessed from the name and host, and accepted only
 *                           when Greenhouse confirms that job id on that board.
 *   paylocity               the job page names the employer's board id.
 *   apploi                  the link is a bare job number (apply-jobs.apploi.com/job/123); the job page
 *                           links the employer's brand page.
 *   jobscore                the link is an apply link (/apply_flow/applications/go?job_id=...); the
 *                           apply page links the employer's careers page.
 *   tal-net                 the /pl/N/ of a posting link is not the board number. The portal the link
 *                           sits under lists its boards; the one holding the posting is taken, else
 *                           the fullest one that is not an events board.
 *   gr8people               an employer's own careers domain (careers.teradata.com): the host is the
 *                           board, checked by its job list.
 * The last four need the crawler to have those adapters (2026-12-28 batch).
 *
 * Workable's shared site (jobs.workable.com/view/...) is not handled here: the worker's marketplace
 * walk already collects those employers (wjb_ boards).
 *
 * Only a board that answers with at least one open job is created, and never one the sandbox rules
 * refuse. Like the mapper, this writes employers to STAGING only, with no jobs;
 * promote-missing-to-prod.js SOURCE=boards ships them and the crawler fetches their jobs. Every
 * answer is remembered in agg_board_lookup, so a rerun only looks up what is new (a board that did not
 * resolve is retried after RECHECK_DAYS).
 *
 *   node scripts/resolve-embedded-boards.js                  # shadow: resolve and count, write no company
 *   APPLY=1 node scripts/resolve-embedded-boards.js          # create the staging companies
 *   KINDS=teamtailor,recruitee LIMIT=50 node ...             # one platform, a small sample
 *
 * Env: APPLY, SOURCES (default tsenta,hirelayer), KINDS, SINCE, LIMIT, CONCURRENCY (default 8), PORTALS,
 * RECHECK_DAYS (default 14), DB (staging only), PROD_URL (read-only, and worth setting: a board
 * production already crawls under another address is recognised by its job ids and not added twice).
 */
const { Pool } = require('pg');
const { sandboxMatch } = require('../src/utils/sandbox-board');
const { getAdapter } = require('../src/adapters');
const { legacyBoardFromUrl, legacyCareerUrl } = require('../src/adapters/successfactors');

const DB = process.env.DB || 'postgres://codev@localhost:5432/jobs_local';
{
  const h = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
  if (!['localhost', '127.0.0.1', '::1'].includes(h)) { console.error('Refusing: staging only.'); process.exit(1); }
}
const APPLY = process.env.APPLY === '1';
const SOURCES = (process.env.SOURCES || 'tsenta,hirelayer').split(',').map((s) => s.trim()).filter(Boolean);
const ALL_KINDS = ['teamtailor', 'recruitee', 'successfactors', 'greenhouse', 'paylocity', 'apploi', 'jobscore', 'tal-net', 'gr8people'];
// One at a time for the platforms whose adapters pace their own requests.
const WIDTH = { paylocity: 2, greenhouse: 4, apploi: 2, jobscore: 2, 'tal-net': 2, gr8people: 2 };
const KINDS = (process.env.KINDS || ALL_KINDS.join(',')).split(',').map((s) => s.trim()).filter((k) => ALL_KINDS.includes(k));
const SINCE = process.env.SINCE || '';
const LIMIT = parseInt(process.env.LIMIT || '0', 10);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '8', 10);
// PORTALS=0 holds back the older SuccessFactors portals: only a crawler that has the portal reader
// (src/adapters/successfactors.js legacyBoard) can fetch them, so they wait for that deploy.
const PORTALS = process.env.PORTALS !== '0';
const RECHECK_DAYS = parseInt(process.env.RECHECK_DAYS || '14', 10);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

// What each source calls the platform, the posting URL and the employer.
const HINTS = {
  tsenta: { platform: "lower(payload->>'atsType')", url: "payload->>'url'", company: "coalesce(payload->>'companyName', payload#>>'{company,name}')" },
  hirelayer: { platform: "lower(payload->>'ats_platform')", url: "payload->>'url'", company: "coalesce(payload->>'organization_name', payload#>>'{company,name}')" },
};

const pool = new Pool({ connectionString: DB, max: 3, statement_timeout: 0 });
const q = (sql, params) => pool.query(sql, params);
const n = (v) => Number(v).toLocaleString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { timeout = 20000, json = false } = {}) {
  let last = null;
  // One more try after a pause: a slow handshake under load is not an answer about the board.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt) await sleep(3000);
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
      const text = res.ok ? await res.text() : '';
      return { ok: res.ok, status: res.status, text, url: res.url };
    } catch (e) {
      const code = e.cause?.code || e.code || '';
      // A host that does not exist, or serves another site's certificate, will not start answering.
      const gone = /ENOTFOUND|EAI_NONAME|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|ECONNREFUSED/.test(code);
      last = { ok: false, status: gone ? 404 : 0, text: '', error: `${code} ${e.message}`.trim() };
      if (gone) return last;
    }
  }
  return last;
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
// A network failure says nothing about the board, so it is retried on the next run, not remembered.
const transient = (r) => r.status === 0 || r.status === 429 || r.status >= 500;

/**
 * One candidate per board-to-be. `key` is what the answer is remembered under; `samples` are a few
 * postings to resolve from.
 */
function candidateOf(kind, url) {
  const host = hostOf(url);
  if (!host) return null;
  if (kind === 'teamtailor') return /(^|\.)teamtailor\.com$/.test(host) ? null : { key: host };
  if (kind === 'recruitee') return /(^|\.)recruitee\.com$/.test(host) ? null : { key: host };
  if (kind === 'successfactors') {
    const legacy = legacyBoardFromUrl(url);
    if (legacy) return { key: `${legacy.host}/${legacy.company}` };
    // Any other page on SAP's own hosts (a login, an agency portal) names no board.
    if (/(^|\.)(successfactors\.\w+|sapsf\.\w+|jobs\.hr\.cloud\.sap)$/.test(host)) return null;
    return { key: host };
  }
  if (kind === 'greenhouse') {
    if (/(^|\.)greenhouse\.io$/.test(host)) return null;
    const jid = /[?&]gh_jid=(\d+)/.exec(url)?.[1];
    return jid ? { key: host, sample: { url, id: jid } } : null;
  }
  if (kind === 'paylocity') {
    const id = /recruiting\.paylocity\.com\/Recruiting\/Jobs\/(?:Details|Apply)\/(\d+)/i.exec(url)?.[1];
    return id ? { key: null, sample: { url, id } } : null;   // keyed by the employer's name below
  }
  if (kind === 'apploi') {
    const id = /^https?:\/\/apply-jobs\.apploi\.com\/job\/(\d+)\/?(?:[?#]|$)/i.exec(url)?.[1];   // a link with the brand is the mapper's
    return id ? { key: null, sample: { url, id } } : null;
  }
  if (kind === 'jobscore') {
    const id = /jobscore\.com\/apply_flow\/[^?#]*\?(?:[^#]*&)?job_id=([A-Za-z0-9_-]+)/i.exec(url)?.[1];
    return id ? { key: null, sample: { url, id } } : null;
  }
  if (kind === 'tal-net') {
    const tenant = /^([a-z0-9-]+)\.tal\.net$/.exec(host)?.[1];
    const id = /\/candidate\/so\/[^?#]*\/opp\/(\d+)/i.exec(url)?.[1];
    const portal = /\/(appcentre-[a-z0-9]+)\//i.exec(url)?.[1]?.toLowerCase() || '-';
    return tenant && id ? { key: `${tenant}/${portal}`, sample: { url, id } } : null;
  }
  if (kind === 'gr8people') return /(^|\.)(workgr8|gr8people)\.com$/.test(host) ? null : { key: host };
  return null;
}

// Staging, and production when PROD_URL is given: a board either of them has is not created again.
const stores = [pool];

/**
 * A custom careers host and the platform's own address (acme.teamtailor.com) are one board with the
 * same postings. When the address board is already crawled, its jobs carry the feed's job ids: the
 * active board holding any of them is returned, so the host is not added as a second copy.
 */
async function boardHoldingJobs(ats, externalIds) {
  if (!externalIds.length) return null;
  for (const db of stores) {
    const { rows } = await db.query(
      `SELECT c.ats_slug FROM jobs j JOIN companies c ON c.id = j.company_id
        WHERE j.external_id = ANY($1::text[]) AND c.ats = $2 AND c.status = 'active' LIMIT 1`, [externalIds, ats]);
    if (rows.length) return rows[0].ats_slug;
  }
  return null;
}

async function haveBoard(ats, slug) {
  for (const db of stores) {
    const { rows } = await db.query('SELECT 1 FROM companies WHERE ats = $1 AND lower(ats_slug) = lower($2) LIMIT 1', [ats, slug]);
    if (rows.length) return true;
  }
  return false;
}

const resolvers = {
  async teamtailor({ key }) {
    const r = await get(`https://${key}/jobs.rss`);
    if (transient(r)) return null;
    const jobs = r.ok && /<rss[\s>]/i.test(r.text) ? (r.text.match(/<item[\s>]/gi) || []).length : 0;
    if (!jobs) return { status: r.ok && /<rss[\s>]/i.test(r.text) ? 'empty' : 'not-a-board' };
    const ids = [...r.text.matchAll(/<guid[^>]*>([^<]+)<\/guid>/gi)].slice(0, 12).map((m) => `teamtailor_${m[1].trim()}`);
    const twin = await boardHoldingJobs('teamtailor', ids);
    if (twin) return { status: 'have-board', ats: 'teamtailor', slug: twin, jobs };
    return { status: 'ok', ats: 'teamtailor', slug: key, career_url: `https://${key}`, jobs };
  },

  async recruitee({ key }) {
    const r = await get(`https://${key}/api/offers`, { json: true });
    if (transient(r)) return null;
    let offers = null;
    try { offers = JSON.parse(r.text).offers; } catch { /* not the feed */ }
    if (!Array.isArray(offers)) return { status: 'not-a-board' };
    if (!offers.length) return { status: 'empty' };
    // Each offer's mailbox is at the board's own address (job.11a91@vanroey.recruitee.com): that
    // address is the board, and the one we may already have.
    const own = offers.map((o) => /@([a-z0-9-]+)\.recruitee\.com$/i.exec(o.mailbox_email || '')?.[1]).find(Boolean)?.toLowerCase();
    if (own) {
      if (await haveBoard('recruitee', own)) return { status: 'have-board', ats: 'recruitee', slug: own, jobs: offers.length };
      return { status: 'ok', ats: 'recruitee', slug: own, career_url: `https://${own}.recruitee.com`, jobs: offers.length };
    }
    const twin = await boardHoldingJobs('recruitee', offers.slice(0, 12).map((o) => `recruitee_${o.id}`));
    if (twin) return { status: 'have-board', ats: 'recruitee', slug: twin, jobs: offers.length };
    return { status: 'ok', ats: 'recruitee', slug: key, career_url: `https://${key}`, jobs: offers.length };
  },

  async successfactors({ key }) {
    if (key.includes('/')) {
      const [host, company] = key.split('/');
      const board = { host, company };
      const r = await get(`${legacyCareerUrl(board)}&career_ns=job_listing_summary&resultType=XML`, { timeout: 60000 });
      if (transient(r)) return null;
      if (!/<Job-Listing>/.test(r.text)) return { status: 'not-a-board' };
      const jobs = (r.text.match(/<Job>/g) || []).length;
      if (!jobs) return { status: 'empty' };
      return { status: 'ok', ats: 'successfactors', slug: key, career_url: legacyCareerUrl(board), jobs };
    }
    // Career Site Builder: the adapter reads /sitemap.xml (a job feed, a list of /job/ pages, or an
    // index of such lists).
    const r = await get(`https://${key}/sitemap.xml`);
    if (transient(r)) return null;
    if (!r.ok || !/^\s*(<\?xml|<urlset|<rss|<sitemapindex)/i.test(r.text)) return { status: 'not-a-board' };
    const count = (xml) => (xml.match(/<item[\s>]/gi) || []).length || (xml.match(/<loc>[^<]*\/job\/[^<]*<\/loc>/gi) || []).length;
    let jobs = count(r.text);
    if (!jobs) {
      const subs = [...r.text.matchAll(/<loc>([^<]+\.xml[^<]*)<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&').trim()).slice(0, 6);
      for (const s of subs) {
        const sub = await get(s);
        if (sub.ok) jobs += count(sub.text);
        if (jobs) break;
      }
    }
    if (!jobs) return { status: 'empty' };
    return { status: 'ok', ats: 'successfactors', slug: key, career_url: `https://${key}`, jobs };
  },

  async greenhouse({ key, samples, name }) {
    const names = new Set();
    // 1. What the employer's own page says.
    for (const s of samples.slice(0, 2)) {
      const page = await get(s.url);
      for (const re of [/boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/gi, /greenhouse\.io\/embed\/job_(?:board|app)(?:\/js)?\?(?:[^"'\s]*&(?:amp;)?)?for=([a-z0-9_-]+)/gi,
        /(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/([a-z0-9_-]+)/gi, /grnhse[^"'\s]{0,40}[?&]for=([a-z0-9_-]+)/gi]) {
        for (const m of page.text.matchAll(re)) if (!['embed', 'v1', 'job_board', 'job_app'].includes(m[1].toLowerCase())) names.add(m[1].toLowerCase());
      }
      if (names.size) break;
    }
    // 2. The usual spellings: the employer's name and its website's own label.
    const squash = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
    const plain = String(name || '').replace(/[,.]?\s+(inc|llc|ltd|limited|corp|corporation|co|gmbh|ag|plc|s\.?a\.?|b\.?v\.?)\.?$/i, '');
    const label = key.replace(/^(www|careers?|jobs?|join|work|apply|boards)\./, '').split('.')[0];
    for (const c of [squash(plain), squash(name), label, squash(plain).replace(/and/g, ''), `${squash(plain)}inc`, `${label}inc`, `${label}hq`]) if (c && c.length > 1) names.add(c);

    let asked = 0;
    for (const board of names) {
      for (const s of samples.slice(0, 3)) {
        const r = await get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${s.id}`, { json: true });
        asked += 1;
        if (transient(r)) return null;
        if (r.ok) {
          const list = await get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs`, { json: true, timeout: 30000 });
          let jobs = 1;
          try { jobs = JSON.parse(list.text).jobs.length || 1; } catch { /* the job itself was found */ }
          return { status: 'ok', ats: 'greenhouse', slug: board, career_url: `https://boards.greenhouse.io/${board}`, jobs };
        }
        // A missing board answers 404 for every job; do not ask it about the other samples.
        if (asked % 3 === 1 && r.status === 404) {
          const exists = await get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}`, { json: true });
          if (!exists.ok) break;
        }
      }
    }
    return { status: 'unresolved' };
  },

  async paylocity({ samples }) {
    await sleep(300 + Math.random() * 900);   // Paylocity soft-blocks a fast reader
    let sawPage = false;
    for (const s of samples.slice(0, 3)) {
      const r = await get(`https://recruiting.paylocity.com/Recruiting/Jobs/Details/${s.id}`);
      if (transient(r)) return null;
      const id = /\/Recruiting\/Jobs\/All\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(r.text)?.[1];
      if (!id) { sawPage = sawPage || r.ok; continue; }
      const slug = id.toLowerCase();
      let jobs = 0;
      try { jobs = (await getAdapter('paylocity').fetchJobs(slug)).jobs.length; } catch (e) {
        if (!/404|not found/i.test(e.message)) return null;
      }
      if (!jobs) return { status: 'empty', ats: 'paylocity', slug };
      return { status: 'ok', ats: 'paylocity', slug, career_url: `https://recruiting.paylocity.com/recruiting/jobs/All/${slug}`, jobs };
    }
    return { status: sawPage ? 'unresolved' : 'job-closed' };
  },

  async apploi({ samples }) {
    const apploi = getAdapter('apploi');
    let open = false;
    for (const s of samples.slice(0, 3)) {
      let brand = null;
      try { brand = await apploi.brandOf(s.id); } catch { return null; }
      if (!brand) continue;
      open = true;
      let jobs = 0;
      try { jobs = (await apploi.fetchJobs(brand, { listOnly: true })).jobs.length; } catch (e) {
        if (!/404|not found/i.test(e.message)) return null;
      }
      if (!jobs) return { status: 'empty', ats: 'apploi', slug: brand };
      return { status: 'ok', ats: 'apploi', slug: brand, career_url: apploi.careerUrl(brand), jobs };
    }
    return { status: open ? 'unresolved' : 'job-closed' };
  },

  async jobscore({ samples }) {
    const jobscore = getAdapter('jobscore');
    for (const s of samples.slice(0, 3)) {
      let code = null;
      try { code = await jobscore.companyOf(s.id); } catch { return null; }
      if (!code) continue;
      let jobs = 0;
      try { jobs = (await jobscore.fetchJobs(code)).jobs.length; } catch (e) {
        if (!/404|not found/i.test(e.message)) return null;
      }
      if (!jobs) return { status: 'empty', ats: 'jobscore', slug: code };
      return { status: 'ok', ats: 'jobscore', slug: code, career_url: jobscore.careerUrl(code), jobs };
    }
    return { status: 'job-closed' };
  },

  async 'tal-net'({ key, samples }) {
    const talnet = getAdapter('talnet');
    const [tenant, portal] = key.split('/');
    let boards;
    try { boards = await talnet.boardsOf(tenant, portal === '-' ? null : portal); } catch (e) {
      return /404|not found/i.test(e.message) ? { status: 'not-a-board' } : null;
    }
    const ids = new Set(samples.map((s) => s.id));
    const open = boards.filter((b) => b.ids.length);
    const board = open.find((b) => b.ids.some((id) => ids.has(id)))
      || open.filter((b) => !/\bevents?\b/i.test(b.title || '')).sort((a, b) => b.ids.length - a.ids.length)[0];
    if (!board) return { status: boards.length ? 'empty' : 'not-a-board' };
    return { status: 'ok', ats: 'talnet', slug: board.slug, career_url: talnet.careerUrl(board.slug), jobs: board.ids.length };
  },

  async gr8people({ key }) {
    const gr8 = getAdapter('gr8people');
    let info;
    try { info = await gr8.boardInfo(key); } catch (e) {
      return /404|not found|unexpected page/i.test(e.message) ? { status: 'not-a-board' } : null;
    }
    if (!info.total) return { status: 'empty', ats: 'gr8people', slug: info.slug };
    return { status: 'ok', ats: 'gr8people', slug: info.slug, career_url: gr8.careerUrl(info.slug), jobs: info.total };
  },
};

/**
 * The portal company ids that a Career Site Builder site already covers. Every such site names its
 * portal company in the page (ssoCompanyId, or company= in its apply links). Read once per host and
 * kept in agg_sf_site.
 */
async function coveredPortalIds(stores) {
  await q('CREATE TABLE IF NOT EXISTS agg_sf_site (host text PRIMARY KEY, company_id text, checked_at timestamptz NOT NULL DEFAULT now())');
  const hosts = new Set();
  for (const db of stores) {
    const { rows } = await db.query("SELECT lower(ats_slug) AS h FROM companies WHERE ats = 'successfactors' AND ats_slug NOT LIKE '%/%' AND ats_slug LIKE '%.%'");
    for (const r of rows) hosts.add(r.h);
  }
  const { rows: mine } = await q("SELECT lower(slug) AS h FROM agg_board_lookup WHERE kind = 'successfactors' AND status = 'ok' AND slug NOT LIKE '%/%'");
  for (const r of mine) hosts.add(r.h);
  const { rows: seen } = await q('SELECT host FROM agg_sf_site WHERE company_id IS NOT NULL OR checked_at > now() - make_interval(days => $1)', [RECHECK_DAYS]);
  const skip = new Set(seen.map((r) => r.host));
  const list = [...hosts].filter((h) => !skip.has(h));
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (i < list.length) {
      const host = list[i]; i += 1;
      const r = await get(`https://${host}/`);
      if (transient(r)) continue;
      const id = /ssoCompanyId["']?\s*[:=]\s*["']([A-Za-z0-9_.$-]+)/.exec(r.text)?.[1]
        || /career\d*\.(?:successfactors|sapsf)\.[a-z]+\/[^"'\s]*[?&](?:amp;)?company=([A-Za-z0-9_.$-]+)/.exec(r.text)?.[1]
        || /[?&](?:amp;)?company=([A-Za-z0-9_.$-]+)/.exec(r.text)?.[1] || null;
      await q(`INSERT INTO agg_sf_site (host, company_id) VALUES ($1, $2)
               ON CONFLICT (host) DO UPDATE SET company_id = EXCLUDED.company_id, checked_at = now()`, [host, id]);
    }
  }));
  const { rows } = await q('SELECT DISTINCT lower(company_id) AS id FROM agg_sf_site WHERE company_id IS NOT NULL AND host = ANY($1::text[])', [[...hosts]]);
  console.log(`  successfactors sites read for their portal id: ${n(list.length)} new, ${n(rows.length)} portal ids covered by a site`);
  return new Set(rows.map((r) => r.id));
}

async function candidates() {
  const parts = SOURCES.filter((s) => HINTS[s]).map((s) => {
    const h = HINTS[s];
    return `SELECT ${h.platform} AS kind, ${h.url} AS url, ${h.company} AS company FROM agg_raw
             WHERE source = '${s}' AND ${h.platform} = ANY($1::text[]) AND coalesce(${h.url}, '') <> ''${SINCE ? ' AND last_fetched_at >= $2::timestamptz' : ''}`;
  });
  if (!parts.length) return new Map();
  const { rows } = await q(parts.join(' UNION ALL '), SINCE ? [KINDS, SINCE] : [KINDS]);
  const byKey = new Map();
  for (const r of rows) {
    const c = candidateOf(r.kind, r.url);
    if (!c) continue;
    const key = c.key || (r.company || '').trim().toLowerCase();
    if (!key) continue;
    const id = `${r.kind}|${key}`;
    let e = byKey.get(id);
    if (!e) { e = { kind: r.kind, key, samples: [], names: new Map(), postings: 0 }; byKey.set(id, e); }
    e.postings += 1;
    if (c.sample && e.samples.length < 3) e.samples.push(c.sample);
    if (r.company) e.names.set(r.company, (e.names.get(r.company) || 0) + 1);
  }
  for (const e of byKey.values()) e.name = [...e.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  return byKey;
}

async function main() {
  await q(`CREATE TABLE IF NOT EXISTS agg_board_lookup (
             kind text NOT NULL, key text NOT NULL, status text NOT NULL, ats text, slug text, career_url text,
             name text, jobs int, postings int, checked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (kind, key))`);
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | sources: ${SOURCES.join(', ')} | platforms: ${KINDS.join(', ')}${SINCE ? ` | pulled since ${SINCE}` : ''}`);

  const all = await candidates();
  console.log(`  postings with a platform but no board in the link: ${n([...all.values()].reduce((t, e) => t + e.postings, 0))}, from ${n(all.size)} employers' sites`);

  // What is already answered: a resolved board for good, anything else until RECHECK_DAYS pass.
  const { rows: known } = await q(`SELECT kind, key FROM agg_board_lookup WHERE status = 'ok' OR checked_at > now() - make_interval(days => $1)`, [RECHECK_DAYS]);
  const done = new Set(known.map((r) => `${r.kind}|${r.key}`));

  // Where the link itself gives the board (a custom host, the older portal), a board we already
  // have needs no lookup.
  const have = new Set();
  const direct = [...all.values()].filter((e) => ['teamtailor', 'recruitee', 'successfactors', 'gr8people'].includes(e.kind));
  let prod = null;
  if (process.env.PROD_URL) { prod = new Pool({ connectionString: process.env.PROD_URL, max: 4, ssl: { rejectUnauthorized: false } }); stores.push(prod); }
  else console.log('  PROD_URL not set: boards are checked against staging only');
  for (const db of stores) {
    for (const kind of new Set(direct.map((e) => e.kind))) {
      const keys = direct.filter((e) => e.kind === kind).map((e) => e.key.toLowerCase());
      const { rows } = await db.query('SELECT lower(ats_slug) AS s FROM companies WHERE ats = $1 AND lower(ats_slug) = ANY($2::text[])', [kind, keys]);
      for (const r of rows) have.add(`${kind}|${r.s}`);
    }
  }

  let todo = [...all.values()].filter((e) => !done.has(`${e.kind}|${e.key}`) && !have.has(`${e.kind}|${e.key.toLowerCase()}`));
  console.log(`  already have the board: ${n(have.size)} | answered before: ${n([...all.keys()].filter((k) => done.has(k)).length)} | to look up: ${n(todo.length)}`);
  if (LIMIT) todo = todo.slice(0, LIMIT);

  // Look up. Paylocity and Greenhouse are one host each, so they are read a few at a time.
  const tally = {};
  let finished = 0;
  const save = async (e, r) => {
    const sandbox = r.status === 'ok' && sandboxMatch({ ats: r.ats, slug: r.slug, careerUrl: r.career_url });
    const status = sandbox ? 'sandbox' : r.status;
    tally[`${e.kind} ${status}`] = (tally[`${e.kind} ${status}`] || 0) + 1;
    await q(`INSERT INTO agg_board_lookup (kind, key, status, ats, slug, career_url, name, jobs, postings)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (kind, key) DO UPDATE SET status = EXCLUDED.status, ats = EXCLUDED.ats, slug = EXCLUDED.slug, career_url = EXCLUDED.career_url,
               name = EXCLUDED.name, jobs = EXCLUDED.jobs, postings = EXCLUDED.postings, checked_at = now()`,
      [e.kind, e.key, status, r.ats || null, r.slug || null, r.career_url || null, e.name, r.jobs || null, e.postings]);
  };
  const runKind = async (kind, width) => {
    const list = todo.filter((e) => e.kind === kind);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => {
      while (i < list.length) {
        const e = list[i]; i += 1;
        let r = null;
        try { r = await resolvers[kind](e); } catch { r = null; }
        if (r) await save(e, r); else tally[`${kind} retry-later`] = (tally[`${kind} retry-later`] || 0) + 1;
        finished += 1;
        if (finished % 250 === 0) console.log(`  ... ${n(finished)} looked up`);
      }
    }));
  };
  const isPortal = (e) => e.kind === 'successfactors' && e.key.includes('/');
  const portals = todo.filter(isPortal);
  todo = todo.filter((e) => !isPortal(e));
  const total = todo.length + portals.length;
  await Promise.all(KINDS.map((k) => runKind(k, WIDTH[k] || CONCURRENCY)));
  if (KINDS.includes('successfactors')) {
    // Portals last: by now every site resolved above is known, so its portal twin can be told apart.
    const covered = await coveredPortalIds(stores);
    // One portal can answer on two hosts (career5 and career012 .successfactors.eu): same company id, same jobs.
    const hostOf = new Map();
    for (const db of stores) {
      const { rows } = await db.query("SELECT ats_slug AS s FROM companies WHERE ats = 'successfactors' AND ats_slug LIKE '%/%'");
      for (const r of rows) hostOf.set(r.s.split('/')[1].toLowerCase(), r.s);
    }
    todo = [];
    for (const e of portals) {
      const id = e.key.split('/')[1].toLowerCase();
      if (covered.has(id)) await save(e, { status: 'site-has-it' });
      else if (hostOf.has(id)) await save(e, { status: 'have-board', ats: 'successfactors', slug: hostOf.get(id) });
      else { hostOf.set(id, e.key); todo.push(e); }
    }
    // A portal resolved on an earlier run, whose site has turned up since, is withdrawn too.
    const { rows: late } = await q(`SELECT key FROM agg_board_lookup WHERE kind = 'successfactors' AND status = 'ok' AND key LIKE '%/%'`);
    for (const r of late) if (covered.has(r.key.split('/')[1].toLowerCase())) await q(`UPDATE agg_board_lookup SET status = 'site-has-it', checked_at = now() WHERE kind = 'successfactors' AND key = $1`, [r.key]);
    await runKind('successfactors', CONCURRENCY);
  }
  if (total) {
    console.log('  this run:');
    for (const [k, v] of Object.entries(tally).sort()) console.log(`    ${k.padEnd(32)} ${n(v)}`);
  }

  // The boards, counted over everything resolved so far for these candidates.
  const { rows: ok } = await q(`
    SELECT r.ats, count(DISTINCT lower(r.slug)) AS boards, sum(r.postings) AS postings,
           count(DISTINCT lower(r.slug)) FILTER (WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.ats = r.ats AND lower(c.ats_slug) = lower(r.slug))) AS fresh
      FROM agg_board_lookup r WHERE r.status = 'ok' AND r.kind = ANY($1::text[]) GROUP BY 1 ORDER BY 2 DESC`, [KINDS]);
  console.log(`  boards resolved: ${ok.map((r) => `${r.ats} ${n(r.boards)} (${n(r.fresh)} not in staging)`).join(', ') || 'none'}`);

  if (!APPLY) { console.log('\nSHADOW — no company written. Re-run with APPLY=1.'); if (prod) await prod.end(); return; }

  // One company per board; where two sites resolve to the same board, the name with most postings.
  const ins = await q(`
    WITH b AS (SELECT DISTINCT ON (ats, lower(slug)) ats, slug, career_url, coalesce(name, slug) AS name
                 FROM agg_board_lookup WHERE status = 'ok' AND kind = ANY($1::text[]) AND career_url IS NOT NULL
                  ${PORTALS ? '' : "AND NOT (kind = 'successfactors' AND key LIKE '%/%')"}
                ORDER BY ats, lower(slug), postings DESC NULLS LAST)
    INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
    SELECT name, split_part(regexp_replace(career_url, '^https?://', ''), '/', 1), ats, slug, career_url, 'active', 'aggregator_pull', NULL, NOW(), NOW()
      FROM b WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.ats = b.ats AND lower(c.ats_slug) = lower(b.slug))
    ON CONFLICT (career_url) DO NOTHING`, [KINDS]);
  console.log(`  companies created: ${n(ins.rowCount)}`);
  if (prod) await prod.end();
}

if (require.main === module) {
  main().then(() => pool.end()).catch(async (e) => { console.error('FATAL', e.message); await pool.end(); process.exit(1); });
}

module.exports = { candidateOf, resolvers };
