'use strict';
/**
 * Phase 2.2: give every board an employer (migrations/0017, grouping in utils/employer-key.js).
 *
 * One pass: read the main boards, key them, create the employers that are missing, refresh the
 * name / domain / logo of employers still on board-sourced values, point each main board at its
 * employer, and give each merged board (canonical_id) its main board's employer. Idempotent: a
 * second pass with nothing new writes nothing. Run hourly by the worker (EMPLOYERS_ASSIGN=1) and
 * by hand with scripts/assign-employers.js.
 *
 * companies.employer_id is not a column companies_mark_index_dirty watches, so assigning it
 * queues no search re-index.
 */
const { employerKeys, hostOf } = require('../utils/employer-key');
const { displayName, isPlaceholderName } = require('../utils/display-name');
const { isEmployerHost } = require('../enrich/board-page');

const BOARDS_SQL = `
  SELECT id, company_name, domain, career_url, logo_url, employer_id, coalesce(last_crawl_jobs, 0) AS jobs
    FROM companies WHERE canonical_id IS NULL`;

const CHUNK = 5000;
const chunks = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
};

/**
 * Pure. Members of one employer -> the board-sourced values: the busiest board's name (else the
 * first named one; a placeholder such as 'DO NOT USE' or 'Default' only when no board has a real
 * name), its domain when that is the employer's own website (isEmployerHost: not a job platform,
 * social or sign-in host, which retractNonEmployerDomains clears and this pass must not put back),
 * and the first logo in the same order.
 */
function employerValues(members) {
  const sorted = [...members].sort((a, b) => b.jobs - a.jobs || a.id - b.id);
  const names = sorted.filter((m) => String(m.company_name || '').trim());
  const named = names.find((m) => !isPlaceholderName(m.company_name)) || names[0];
  const site = sorted.map((m) => hostOf(m.domain)).find((h) => isEmployerHost(h)) || null;
  const logo = sorted.find((m) => m.logo_url)?.logo_url || null;
  return { name: named ? named.company_name.trim() : null, domain: site, logo_url: logo };
}

async function assignEmployers(q, { apply = false, log = () => {} } = {}) {
  const { rows: boards } = await q(BOARDS_SQL);
  const { keys } = employerKeys(boards);
  const groups = new Map();
  for (const b of boards) {
    const k = keys.get(b.id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  const { rows: existing } = await q('SELECT id, key, name, name_source, domain, domain_source, logo_url, logo_source FROM employers');
  const byKey = new Map(existing.map((e) => [e.key, e]));

  const totals = { boards: boards.length, employers: groups.size, multiBoard: 0, toCreate: 0, toRefresh: 0,
    boardsToPoint: 0, created: 0, refreshed: 0, pointed: 0, merged: 0, displayNames: 0 };
  const create = [], refresh = [];
  for (const [key, members] of groups) {
    if (members.length > 1) totals.multiBoard++;
    const v = employerValues(members);
    const e = byKey.get(key);
    if (!e) { create.push({ key, ...v }); continue; }
    const upd = {};
    for (const f of ['name', 'domain', 'logo_url']) {
      const src = e[`${f === 'logo_url' ? 'logo' : f}_source`];
      if ((src == null || src === 'board') && v[f] != null && v[f] !== e[f]) upd[f] = v[f];
    }
    if (Object.keys(upd).length) refresh.push({ id: e.id, name: upd.name ?? e.name, domain: upd.domain ?? e.domain, logo_url: upd.logo_url ?? e.logo_url });
  }
  totals.toCreate = create.length;
  totals.toRefresh = refresh.length;

  if (apply) {
    for (const part of chunks(create)) {
      const r = await q(`INSERT INTO employers (key, name, name_source, domain, domain_source, logo_url, logo_source)
                         SELECT k, n, CASE WHEN n IS NULL THEN NULL ELSE 'board' END,
                                d, CASE WHEN d IS NULL THEN NULL ELSE 'board' END,
                                l, CASE WHEN l IS NULL THEN NULL ELSE 'board' END
                           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS v(k, n, d, l)
                         ON CONFLICT (key) DO NOTHING`,
        [part.map((c) => c.key), part.map((c) => c.name), part.map((c) => c.domain), part.map((c) => c.logo_url)]);
      totals.created += r.rowCount;
    }
    for (const part of chunks(refresh)) {
      const r = await q(`UPDATE employers e SET name = v.n, domain = v.d, logo_url = v.l, updated_at = now(),
                                name_source = CASE WHEN v.n IS NULL THEN e.name_source ELSE 'board' END,
                                domain_source = CASE WHEN v.d IS NULL THEN e.domain_source ELSE 'board' END,
                                logo_source = CASE WHEN v.l IS NULL THEN e.logo_source ELSE 'board' END
                           FROM unnest($1::int[], $2::text[], $3::text[], $4::text[]) AS v(id, n, d, l)
                          WHERE e.id = v.id`,
        [part.map((r) => r.id), part.map((r) => r.name), part.map((r) => r.domain), part.map((r) => r.logo_url)]);
      totals.refreshed += r.rowCount;
    }
    if (create.length) {
      const { rows } = await q('SELECT id, key FROM employers WHERE key = ANY($1::text[])', [create.map((c) => c.key)]);
      for (const r of rows) byKey.set(r.key, r);
    }
  }

  const point = [];
  for (const b of boards) {
    const e = byKey.get(keys.get(b.id));
    const want = e ? e.id : null;
    if (want == null) { if (!apply) totals.boardsToPoint++; continue; }   // dry run: employer not created yet
    if (b.employer_id !== want) point.push({ id: b.id, employer_id: want });
  }
  totals.boardsToPoint += point.length;
  if (apply) {
    for (const part of chunks(point)) {
      const r = await q(`UPDATE companies c SET employer_id = v.e FROM unnest($1::int[], $2::int[]) AS v(id, e)
                          WHERE c.id = v.id AND c.employer_id IS DISTINCT FROM v.e`,
        [part.map((p) => p.id), part.map((p) => p.employer_id)]);
      totals.pointed += r.rowCount;
    }
    const m = await q(`UPDATE companies c SET employer_id = main.employer_id FROM companies main
                        WHERE c.canonical_id = main.id AND c.employer_id IS DISTINCT FROM main.employer_id`);
    totals.merged = m.rowCount;
  }
  totals.displayNames = await refreshDisplayNames(q, { apply });
  log(`employers: ${totals.employers} for ${totals.boards} boards (${totals.multiBoard} with 2+ boards); `
    + `create ${totals.toCreate}, refresh ${totals.toRefresh}, point ${totals.boardsToPoint}`);
  return totals;
}

/**
 * Phase 2.4: employers.display_name = displayName(name) (src/utils/display-name.js) wherever it
 * differs. Returns how many differ (dry) or were written (apply). Reads every employer once: ~415k
 * short rows, fine for an hourly pass; the update touches only changed rows.
 */
async function refreshDisplayNames(q, { apply = false } = {}) {
  const { rows } = await q('SELECT id, name, display_name FROM employers');
  const changed = rows.map((e) => ({ id: e.id, dn: displayName(e.name) })).filter((x, i) => x.dn !== rows[i].display_name);
  if (!apply) return changed.length;
  let n = 0;
  for (const part of chunks(changed)) {
    const r = await q(`UPDATE employers e SET display_name = v.dn FROM unnest($1::int[], $2::text[]) AS v(id, dn)
                        WHERE e.id = v.id AND e.display_name IS DISTINCT FROM v.dn`,
      [part.map((x) => x.id), part.map((x) => x.dn)]);
    n += r.rowCount;
  }
  return n;
}

module.exports = { assignEmployers, employerValues, refreshDisplayNames };
