/**
 * Phase 2.1, one row per posting: merge company rows that are the same board.
 *
 * The same board was stored as several company rows, and each row's crawl filed the board's
 * postings under its own company_id: 745,643 live postings held by 1.91M rows on 2026-12-06
 * (Workday 1.05M of the 1.16M extra rows: Johnson & Johnson's tenant was 8 rows, one per site,
 * locale and pod). Search showed the copies.
 *
 * Board identity is (ats, lower(ats_slug)), as for posting_key (migrations/0010), with Taleo's
 * alias host folded in (boardKey: tas-hyatt.taleo.net is hyatt.taleo.net), and three guards,
 * because a shared slug alone has merged unrelated companies before (scripts/dedup-ats-duplicates.js):
 *   - a generic slug ("careers", "jobs", "apply", "hcmUI") or a locale ("en-us") is a mis-read URL
 *     segment, not a board: never merged;
 *   - Workday: the slug must be the tenant in the career URL's host. Rows whose slug is not
 *     (a locale read as the slug) are repaired first (repairWorkdaySlugs), so they join their real
 *     tenant instead of each other;
 *   - other platforms: a row joins the main board only if it shares at least one posting id with it
 *     (any state). A row with nothing in common is left alone; a rerun picks it up once it does.
 *
 * Per group: the main board is the row others already point at (a rerun), else the active row with
 * the most live jobs, then the lowest id. The others get companies.canonical_id = main. On
 * platforms where one board has several sites (MULTI_SITE: a Workday tenant's sites list different
 * postings), a merged row stays active as a source unless its normalized URL repeats one already
 * crawled; elsewhere every merged row is set to status 'merged' and is no longer crawled.
 *
 * Jobs, per posting id held live by a merged row:
 *   - the main board holds it live: the copy is retired (removed_reason 'duplicate_board'); the main
 *     row keeps the latest last_seen_at of all copies and a description if it had none;
 *   - the main board holds it removed: that row is revived with the copy's freshness (and its
 *     unverified mark), and the copy is retired. (external_id, company_id) is unique, so it cannot
 *     simply move;
 *   - the main board does not hold it: the freshest copy moves to the main board, others retire.
 * Nothing is deleted. Writes go through jobs_set_posting_key (migrations/0015), so later crawls of
 * a merged row file under the main board too.
 *
 * Paced on the search outbox: retired and moved rows are index changes.
 */
const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '40000', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
const REASON = 'duplicate_board';

const GENERIC_SLUG = /^(company|companies|jobs|job|job-openings|career|careers|careersection|careers-home|opportunities|positions|openings|talent|people|team|about|home|index|search|apply|hiring|main|portal|site|page|default|external|internal|psc|en|us|www|vacancies|listings|hcmui|recruit)$/i;
// A locale read as the slug ("en-us"). Bare two-letter slugs are real tenants (Workday 'jj').
const LOCALE_SLUG = /^[a-z]{2}[-_][a-z]{2}$/i;
const MULTI_SITE = new Set(['workday', 'oracle', 'successfactors', 'taleo']);

// Taleo serves every board on a second host too, tas-<board>.taleo.net, with the same postings,
// and discovery stored both: 13 boards twice on 2026-12-12 (Hyatt, Arup, UHG, Cognizant...).
const TALEO_ALIAS = /^tas-/;
/** The board a row belongs to: (ats, slug) lowercased, a Taleo alias host on its board. */
const boardKey = (ats, slug) => {
  const s = String(slug || '').toLowerCase();
  return `${ats}:${ats === 'taleo' ? s.replace(TALEO_ALIAS, '') : s}`;
};
const BOARD_SLUG_SQL = "CASE WHEN ats = 'taleo' THEN regexp_replace(lower(ats_slug), '^tas-', '') ELSE lower(ats_slug) END";

const mergeableSlug = (slug) => {
  const s = String(slug || '').trim();
  return s !== '' && !GENERIC_SLUG.test(s) && !LOCALE_SLUG.test(s);
};

// The tenant is the host's first label, with or without a pod (petco.myworkdayjobs.com,
// petco.wd1.myworkdayjobs.com). On a bare pod host (wd3.myworkdaysite.com/recruiting/bluescope)
// it is the segment after /recruiting/.
const WORKDAY_HOST = /^https?:\/\/([a-z0-9_-]+)\.(?:wd\d+\.)?(?:myworkdayjobs|myworkdaysite)\.com(\/[^?#]*)?/i;
const workdayTenant = (url) => {
  const m = WORKDAY_HOST.exec(String(url || ''));
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (!/^wd\d+$/.test(host)) return host;
  const r = /^\/recruiting\/([a-z0-9_-]+)/i.exec(m[2] || '');
  return r ? r[1].toLowerCase() : null;
};

// Same page, spelled differently: scheme, www, Workday pod, locale segment, case, trailing slash,
// query and fragment do not make a different site.
function normalizeUrl(url) {
  return String(url || '').toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '')
    .replace(/^tas-(?=[a-z0-9-]+\.taleo\.net)/, '')
    .replace(/[?#].*$/, '')
    .replace(/\.wd\d+\.(myworkdayjobs|myworkdaysite)\.com/, '.$1.com')
    .replace(/\/[a-z]{2}-[a-z]{2}(?=\/|$)/g, '')
    .replace(/\/+$/, '');
}

/**
 * Plan one group: members [{id, ats, ats_slug, career_url, status, canonical_id, live}] sharing
 * (ats, lower(ats_slug)); `related` = ids known to share a posting with the chosen main board (or
 * null for Workday, where the tenant check stands in for it). Pure.
 * Returns { skip } or { main, join: [ids], deactivate: [ids] }.
 */
function chooseMain(members) {
  const pointedAt = new Set(members.filter((m) => m.canonical_id != null).map((m) => m.canonical_id));
  const prior = members.find((m) => pointedAt.has(m.id) && m.canonical_id == null);
  if (prior) return prior;
  // A Taleo alias row (tas-...) is never the main board while its board's own row is there.
  const alias = (m) => (m.ats === 'taleo' && TALEO_ALIAS.test(String(m.ats_slug || '').toLowerCase()) ? 1 : 0);
  return [...members].sort((a, b) => (b.status === 'active') - (a.status === 'active')
    || alias(a) - alias(b) || b.live - a.live || a.id - b.id)[0];
}

function planGroup(members, related, { trusted = false } = {}) {
  const ats = members[0].ats;
  // trusted: a group a person checked by hand (ONLY=), so a generic slug is no reason to skip it.
  if (!trusted && !mergeableSlug(members[0].ats_slug)) return { skip: 'generic_slug' };
  let pool = members;
  if (ats === 'workday') {
    const slug = String(members[0].ats_slug).toLowerCase();
    pool = members.filter((m) => workdayTenant(m.career_url) === slug);
    if (pool.length < 2) return { skip: 'workday_tenant_mismatch' };
  }
  const main = chooseMain(pool);
  const join = pool.filter((m) => m.id !== main.id
    && (m.canonical_id === main.id || related == null || related.has(m.id)));
  if (!join.length) return { skip: 'no_shared_posting', main: main.id };

  const deactivate = [];
  if (MULTI_SITE.has(ats)) {
    const crawled = new Set(main.status === 'active' ? [normalizeUrl(main.career_url)] : []);
    for (const m of [...join].sort((a, b) => b.live - a.live || a.id - b.id)) {
      if (m.status !== 'active') continue;
      const u = normalizeUrl(m.career_url);
      if (crawled.has(u)) deactivate.push(m.id); else crawled.add(u);
    }
  } else {
    for (const m of join) if (m.status === 'active') deactivate.push(m.id);
  }
  return { main: main.id, join: join.map((m) => m.id), deactivate };
}

/**
 * Decide the jobs of one group. copies: live rows of joined boards [{id, external_id, last_seen_at,
 * has_description, unverified_at}]; mainRows: the main board's rows for those ids [{id, external_id,
 * removed_at, last_seen_at, has_description}]. Pure.
 */
function planJobs(copies, mainRows) {
  const byId = new Map();
  for (const c of copies) {
    if (!byId.has(c.external_id)) byId.set(c.external_id, []);
    byId.get(c.external_id).push(c);
  }
  const mainBy = new Map(mainRows.map((r) => [r.external_id, r]));
  const t = (v) => (v ? new Date(v).getTime() : 0);
  const retire = [], move = [], revive = [], refresh = [];
  for (const [eid, list] of byId) {
    list.sort((a, b) => t(b.last_seen_at) - t(a.last_seen_at) || a.id - b.id);
    const freshest = list[0];
    const withText = list.find((c) => c.has_description);
    const m = mainBy.get(eid);
    if (m && !m.removed_at) {
      for (const c of list) retire.push(c.id);
      if (t(freshest.last_seen_at) > t(m.last_seen_at) || (!m.has_description && withText)) {
        refresh.push({ id: m.id, last_seen_at: freshest.last_seen_at, from: withText && !m.has_description ? withText.id : null });
      }
    } else if (m) {
      for (const c of list) retire.push(c.id);
      revive.push({ id: m.id, last_seen_at: freshest.last_seen_at, unverified_at: freshest.unverified_at || null,
        from: withText && !m.has_description ? withText.id : null });
    } else {
      move.push(freshest.id);
      for (const c of list.slice(1)) retire.push(c.id);
    }
  }
  return { retire, move, revive, refresh };
}

const OUTBOX_SQL = 'SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL';
async function waitForOutbox(q, { maxOutbox = MAX_OUTBOX, pollMs = POLL_MS, sleep, log }) {
  for (;;) {
    const { rows: [o] } = await q(OUTBOX_SQL);
    if (o.n < maxOutbox) return;
    log(`search outbox at ${o.n} (limit ${maxOutbox}), waiting`);
    await sleep(pollMs);
  }
}

/** Workday rows whose slug is not the tenant in their URL (same rule as workdayTenant). */
const WORKDAY_MISMATCH_SQL = `
  SELECT id, ats_slug, career_url, tenant FROM (
    SELECT id, ats_slug, career_url,
           CASE WHEN lower(career_url) ~ '^https?://wd[0-9]+\\.(myworkdayjobs|myworkdaysite)\\.com'
                THEN substring(lower(career_url) from '^https?://[^/]+/recruiting/([a-z0-9_-]+)')
                ELSE substring(lower(career_url) from '^https?://([a-z0-9_-]+)\\.(?:wd[0-9]+\\.)?(?:myworkdayjobs|myworkdaysite)\\.com')
           END AS tenant
      FROM companies WHERE ats = 'workday') w
   WHERE tenant IS NOT NULL AND lower(ats_slug) IS DISTINCT FROM tenant`;

async function repairWorkdaySlugs(q, { apply, log }) {
  const { rows } = await q(WORKDAY_MISMATCH_SQL);
  if (apply && rows.length) {
    const ids = rows.map((r) => r.id);
    await q(`UPDATE companies c SET ats_slug = v.tenant, updated_at = now()
               FROM unnest($1::int[], $2::text[]) AS v(id, tenant) WHERE c.id = v.id`,
      [ids, rows.map((r) => r.tenant)]);
    // posting_key is fixed when a row is written; touching external_id re-runs the trigger.
    const r = await q(`UPDATE jobs SET external_id = external_id
                        WHERE company_id = ANY($1::int[]) AND removed_at IS NULL`, [ids]);
    log(`workday slugs repaired: ${rows.length} boards, ${r.rowCount} live jobs re-keyed`);
  }
  return rows;
}

const groupsSql = (hasCanonical) => `
  SELECT c.id, c.ats, c.ats_slug, c.career_url, c.status, ${hasCanonical ? 'c.canonical_id' : 'NULL::int AS canonical_id'}
    FROM companies c
    JOIN (SELECT ats, ${BOARD_SLUG_SQL} AS s FROM companies
           WHERE coalesce(ats, '') <> '' AND coalesce(ats_slug, '') <> ''
           GROUP BY 1, 2 HAVING count(*) > 1) g
      ON g.ats = c.ats AND g.s = ${BOARD_SLUG_SQL.replace(/\b(ats|ats_slug)\b/g, 'c.$1')}
   ORDER BY c.ats, g.s, c.id`;

const LIVE_SQL = `SELECT company_id, count(*)::int AS n FROM jobs
                   WHERE company_id = ANY($1::int[]) AND removed_at IS NULL GROUP BY 1`;

// Joined rows that share a posting id with the main board, in any state.
const RELATED_SQL = `
  SELECT DISTINCT o.company_id FROM jobs m
    JOIN jobs o ON o.external_id = m.external_id AND o.company_id = ANY($2::int[])
   WHERE m.company_id = $1`;

const COPIES_SQL = `SELECT id, external_id, last_seen_at, description IS NOT NULL AS has_description, unverified_at
                      FROM jobs WHERE company_id = ANY($1::int[]) AND removed_at IS NULL`;
const MAIN_ROWS_SQL = `SELECT id, external_id, removed_at, last_seen_at, description IS NOT NULL AS has_description
                         FROM jobs WHERE company_id = $1 AND external_id = ANY($2::text[])`;

async function loadGroups(q, hasCanonical) {
  const { rows } = await q(groupsSql(hasCanonical));
  const live = new Map();
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 5000) {
    const r = await q(LIVE_SQL, [ids.slice(i, i + 5000)]);
    for (const x of r.rows) live.set(x.company_id, x.n);
  }
  const groups = new Map();
  for (const r of rows) {
    r.live = live.get(r.id) || 0;
    const k = boardKey(r.ats, r.ats_slug);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.values()];
}

const chunks = (list, size = 5000) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

async function applyGroup(q, plan, jobs) {
  await q('BEGIN');
  try {
    await q('UPDATE companies SET canonical_id = $1, updated_at = now() WHERE id = ANY($2::int[])', [plan.main, plan.join]);
    await q('UPDATE companies SET canonical_id = NULL WHERE id = $1 AND canonical_id IS NOT NULL', [plan.main]);
    if (plan.deactivate.length) {
      await q(`UPDATE companies SET status = 'merged', updated_at = now() WHERE id = ANY($1::int[])`, [plan.deactivate]);
    }
    if (jobs.retire.length) {
      await q(`UPDATE jobs SET removed_at = now(), removed_reason = '${REASON}'
                WHERE id = ANY($1::bigint[]) AND removed_at IS NULL`, [jobs.retire]);
    }
    // One statement per chunk, not per row: the merge runs over a tunnel (~200 ms a round trip) and a
    // Workday group can refresh 20k rows inside this transaction.
    for (const part of chunks(jobs.revive)) {
      await q(`UPDATE jobs m SET removed_at = NULL, removed_reason = NULL, absent_syncs = 0,
                      last_seen_at = greatest(m.last_seen_at, v.seen), unverified_at = v.unverified,
                      description = coalesce(m.description, (SELECT s.description FROM jobs s WHERE s.id = v.src))
                 FROM unnest($1::bigint[], $2::timestamp[], $3::timestamptz[], $4::bigint[]) AS v(id, seen, unverified, src)
                WHERE m.id = v.id`,
        [part.map((r) => r.id), part.map((r) => r.last_seen_at), part.map((r) => r.unverified_at), part.map((r) => r.from)]);
    }
    for (const part of chunks(jobs.refresh)) {
      await q(`UPDATE jobs m SET last_seen_at = greatest(m.last_seen_at, v.seen),
                      description = coalesce(m.description, (SELECT s.description FROM jobs s WHERE s.id = v.src))
                 FROM unnest($1::bigint[], $2::timestamp[], $3::bigint[]) AS v(id, seen, src)
                WHERE m.id = v.id`,
        [part.map((r) => r.id), part.map((r) => r.last_seen_at), part.map((r) => r.from)]);
    }
    if (jobs.move.length) {
      await q('UPDATE jobs SET company_id = $1 WHERE id = ANY($2::bigint[]) AND removed_at IS NULL', [plan.main, jobs.move]);
    }
    await q('COMMIT');
  } catch (e) {
    await q('ROLLBACK').catch(() => {});
    throw e;
  }
}

/**
 * Plan (and with apply, run) the whole merge. q runs one statement on ONE connection (applyGroup
 * uses BEGIN/COMMIT). Returns totals.
 */
async function mergeDuplicateBoards(q, { apply = false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {}, maxOutbox = MAX_OUTBOX, pollMs = POLL_MS, shouldStop = () => false, samples = 10,
  hasCanonical = true, only = null } = {}) {
  if (apply && !hasCanonical) throw new Error('companies.canonical_id is missing: apply migration 0015 first');
  const totals = { workdaySlugsRepaired: 0, groups: 0, merged: 0, boardsJoined: 0, boardsDeactivated: 0,
    skipped: {}, retire: 0, move: 0, revive: 0, refresh: 0, retireByAts: {}, sample: [] };
  const repaired = only ? [] : await repairWorkdaySlugs(q, { apply, log });
  totals.workdaySlugsRepaired = repaired.length;

  // only: ['ats:slug', ...] restricts the run to groups a person checked, and merges them even
  // when the slug is generic (Workday tenant `us` is Tobii Dynavox's real tenant).
  const onlySet = only ? new Set(only.map((k) => k.toLowerCase())) : null;
  const groups = (await loadGroups(q, hasCanonical))
    .filter((m) => !onlySet || onlySet.has(boardKey(m[0].ats, m[0].ats_slug)));
  const trusted = !!onlySet;
  totals.groups = groups.length;
  let seen = 0;
  for (const members of groups) {
    if (shouldStop()) { totals.stopped = true; break; }
    if (++seen % 1000 === 0) log(`${seen}/${groups.length} groups, ${totals.merged} merged, ${totals.retire} copies retired`);
    let related = null;
    if (members[0].ats !== 'workday' && (trusted || mergeableSlug(members[0].ats_slug))) {
      const main = chooseMain(members);
      const others = members.filter((m) => m.id !== main.id).map((m) => m.id);
      const r = await q(RELATED_SQL, [main.id, others]);
      related = new Set(r.rows.map((x) => x.company_id));
    }
    const plan = planGroup(members, related, { trusted });
    if (plan.skip) { totals.skipped[plan.skip] = (totals.skipped[plan.skip] || 0) + 1; continue; }

    const { rows: copies } = await q(COPIES_SQL, [plan.join]);
    const done = !copies.length && !plan.deactivate.length
      && plan.join.every((id) => members.find((m) => m.id === id).canonical_id === plan.main);
    if (done) { totals.skipped.already_merged = (totals.skipped.already_merged || 0) + 1; continue; }
    const { rows: mainRows } = copies.length
      ? await q(MAIN_ROWS_SQL, [plan.main, [...new Set(copies.map((c) => c.external_id))]])
      : { rows: [] };
    const jobs = planJobs(copies, mainRows);

    totals.merged++;
    totals.boardsJoined += plan.join.length;
    totals.boardsDeactivated += plan.deactivate.length;
    for (const k of ['retire', 'move', 'revive', 'refresh']) totals[k] += jobs[k].length;
    totals.retireByAts[members[0].ats] = (totals.retireByAts[members[0].ats] || 0) + jobs.retire.length;
    if (totals.sample.length < samples && copies.length) {
      totals.sample.push({ ats: members[0].ats, slug: members[0].ats_slug, main: plan.main, join: plan.join,
        deactivate: plan.deactivate, retire: jobs.retire.length, move: jobs.move.length, revive: jobs.revive.length });
    }
    if (apply) {
      await waitForOutbox(q, { maxOutbox, pollMs, sleep, log });
      try {
        await applyGroup(q, plan, jobs);
      } catch (e) {
        // A crawl filed one of these postings under the main board between the read and the
        // write: (external_id, company_id) collides. The group is rolled back whole; a rerun
        // plans it again from the new state.
        if (e.code !== '23505') throw e;
        totals.conflicts = (totals.conflicts || 0) + 1;
        log(`group ${members[0].ats}:${members[0].ats_slug} collided with a concurrent crawl, left for a rerun`);
      }
    }
  }
  return totals;
}

module.exports = {
  mergeDuplicateBoards, planGroup, planJobs, chooseMain, normalizeUrl, workdayTenant, mergeableSlug,
  repairWorkdaySlugs, REASON, MULTI_SITE, boardKey, groupsSql,
};
