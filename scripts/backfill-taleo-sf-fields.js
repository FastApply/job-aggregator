#!/usr/bin/env node
/**
 * Give live Taleo and SuccessFactors rows the title, place and posting date their pages name.
 *
 *   DATABASE_URL=... NODE_ENV=production node scripts/backfill-taleo-sf-fields.js           # SHADOW
 *   DATABASE_URL=... NODE_ENV=production APPLY=1 node scripts/backfill-taleo-sf-fields.js   # armed
 *
 * On 2026-12-16, 196 of the newest 200 live Taleo rows had no location and all 200 no posting date;
 * every First Apply search sends a location, so Taleo jobs were found about once a day. The adapters
 * are fixed (src/utils/taleo-page.js, src/adapters/successfactors.js); a crawl heals the rows it
 * reaches, but a big Taleo board finishes only part of its detail pages per crawl. This reaches the
 * rest. Two passes per platform:
 *
 *   1. From the stored row, no request: a title still URL-encoded ("F%26B Team Leader") is decoded;
 *      a row of a one-region employer (src/utils/taleo-regions.js: Alberta Health Services and the
 *      Alberta care agencies, NSW Health, Hospital Authority, ...) whose place names no country gets
 *      the region ("Alberta, Canada");
 *      a description fragment stored as department ("!*!%3Cp...") is cleared; a Taleo location tree
 *      stored as department ("USA-PA-Carlisle", UPMC) becomes the location; a code-shaped Taleo
 *      location ("US-NY-Stony Brook") is written "Stony Brook, NY, United States"; a SuccessFactors
 *      feed location whose postcode hid its country ("Beloit, US, 53511-9554") is rewritten.
 *   2. One page request per row still without a location or posting date, or whose title is not a
 *      title (a description sentence; "Careers at Baylor Scott & White Health", the home page Taleo
 *      redirected to). Taleo rows go through the adapter's detail reader (fetchJobDetail);
 *      SuccessFactors rows read from a feed (raw_data.source = 'rss') are left to the crawl, which
 *      reads the whole feed at once. A page that is gone or names nothing changes nothing.
 *
 * Only empty fields are filled (a stored location or date is never replaced by a fetched one, except
 * the pass-1 rewrites above), so it is safe to rerun. remote_worldwide is re-derived for a row that
 * gains a place, since an empty place read as open anywhere. The index trigger (migrations/0003)
 * queues every changed row; this waits while the outbox holds MAX_OUTBOX rows. Resumable per platform
 * from CKPT.<ats>.
 *
 * Every live Taleo row lacks a posting date, so pass 2 reads every Taleo page once: SINCE_DAYS
 * (default 45) keeps it to the rows search can return (its window is 30 days); 0 reads them all.
 *
 * Env: ATS (taleo,successfactors) · NETWORK (1; 0 = pass 1 only) · SINCE_DAYS (45; pass 2 only) ·
 * LIMIT (pages to read; 40 in shadow, none when armed) · CONCURRENCY (3) · BATCH (500) ·
 * MAX_OUTBOX (20000) · POLL_MS (20000) · CKPT (/tmp/taleo-sf-fields-backfill)
 */
const fs = require('fs');
const {
  cleanTitle, normaliseTaleoLocation, isTaleoLocationTree,
} = require('../src/utils/taleo-page');
const { placeWithRegion, tenantRegion } = require('../src/utils/taleo-regions');
const { classifyJob } = require('../src/utils/classify');

const isJunkDepartment = (d) => !!d && (d.startsWith('!*!') || /<|%3C/i.test(d) || d.length > 120);
/** A stored Taleo title that is not a title: encoded or markup text, a sentence, a site's name. */
const suspectTitle = (t) => !t || cleanTitle(t) === null || /^careers (at|with)\b/i.test(t);

/**
 * Pass 1, pure: the fields a row's stored values repair, or null.
 * Returns { title?, location?, department? } with only the fields that change ('department' may be null).
 */
function storedRepair(row) {
  const out = {};
  if (row.ats === 'taleo') {
    // Decoded or unescaped, not merely re-spaced: a whitespace-only change would re-index the row
    // for nothing.
    const title = cleanTitle(row.title);
    if (title && title !== String(row.title || '').replace(/\s+/g, ' ').trim()) out.title = title;
    let location = row.location;
    if (row.department && isTaleoLocationTree(row.department)) {
      if (!location) location = row.department;
      out.department = null;
    } else if (isJunkDepartment(row.department)) {
      out.department = null;
    }
    if (location && isTaleoLocationTree(location)) location = normaliseTaleoLocation(location);
    // A one-region employer (Alberta Health Services, NSW Health, ...): a place that names no
    // country gets the region, and no place at all gets the region alone (src/utils/taleo-regions.js).
    const target = taleoTarget(row.url);
    if (target) location = placeWithRegion(location, target.tenant);
    if (location && location !== row.location) out.location = location;
  } else if (row.ats === 'successfactors' && row.location) {
    const { feedLocation } = require('../src/adapters/successfactors');
    const location = feedLocation(row.location);
    if (location !== row.location) out.location = location;
  }
  return Object.keys(out).length ? out : null;
}

/** Whether a row still needs its page read after pass 1 (`fixed` = storedRepair's answer). */
function needsPage(row, fixed) {
  if (row.recent === false) return false;
  const location = fixed && 'location' in fixed ? fixed.location : row.location;
  const title = fixed && fixed.title ? fixed.title : row.title;
  if (row.ats === 'successfactors') return row.source !== 'rss' && (!location || !row.posted_at);
  const target = taleoTarget(row.url);
  const regionOnly = !!target && !!location && location === tenantRegion(target.tenant);
  return !location || regionOnly || !row.posted_at || suspectTitle(title) || / in [^,]+, /.test(String(title || ''));
}

/** The Taleo coordinates of a stored row's URL, or null. */
function taleoTarget(url) {
  const m = /^https:\/\/([a-z0-9-]+)\.taleo\.net\/careersection\/([^/]+)\/jobdetail\.ftl\?job=([^&]+)/i.exec(String(url || ''));
  if (!m) return null;
  try { return { tenant: m[1], portal: decodeURIComponent(m[2]), jobId: decodeURIComponent(m[3]) }; } catch { return null; }
}

/** Pass 2, pure: the fields a fetched detail record fills on top of `fixed` (pass 1), or null. */
function pageRepair(row, fixed, detail) {
  if (!detail) return null;
  const out = {};
  const location = fixed && 'location' in fixed ? fixed.location : row.location;
  // A place that is only the employer's region ("Alberta, Canada", from pass 1) gives way to the
  // page's own ("Royal Alexandra Hospital, Edmonton, Alberta, Canada").
  const target = row.ats === 'taleo' ? taleoTarget(row.url) : null;
  const regionOnly = !!target && !!location && location === tenantRegion(target.tenant);
  if ((!location || regionOnly) && detail.location && detail.location !== location) out.location = detail.location;
  if (!row.posted_at && detail.posted_at) out.posted_at = detail.posted_at;
  const title = fixed && fixed.title ? fixed.title : row.title;
  // Rows read from a SelectMinds page's og:title carry the place: "Patient Care Technician -
  // Melanoma/Sarcoma in United States, Texas, Houston, Houston (TX Med Ctr)" (MD Anderson, McLaren).
  const withPlace = !!detail.title && String(title || '').startsWith(`${detail.title} in `);
  if (row.ats === 'taleo' && (suspectTitle(title) || withPlace) && detail.title && detail.title !== title) out.title = detail.title;
  const department = fixed && 'department' in fixed ? fixed.department : row.department;
  if (row.ats === 'taleo' && !department && detail.department && detail.department !== row.department) out.department = detail.department;
  return Object.keys(out).length ? out : null;
}

async function readPage(row) {
  if (row.ats === 'taleo') {
    const t = taleoTarget(row.url);
    if (!t) return null;
    return require('../src/adapters/taleo').fetchJobDetail(t.tenant, t.portal, t.jobId);
  }
  const sf = require('../src/adapters/successfactors');
  const d = await sf.fetchDetail(row.url);
  if (!d) return null;
  return { ...d, location: d.location || sf.locationFallback(d.description, row.url, d.title || row.title) };
}

async function main() {
  const db = require('../src/db/connection');
  const q = db.queryWithTimeout ? (sql, p) => db.queryWithTimeout(sql, p, 120000) : (sql, p) => db.query(sql, p);
  const APPLY = process.env.APPLY === '1';
  const NETWORK = process.env.NETWORK !== '0';
  const LIMIT = parseInt(process.env.LIMIT || (APPLY ? '0' : '40'), 10);
  const CONCURRENCY = parseInt(process.env.CONCURRENCY || '3', 10);
  const SINCE_DAYS = parseInt(process.env.SINCE_DAYS || '45', 10);
  const BATCH = parseInt(process.env.BATCH || '500', 10);
  const MAX_OUTBOX = parseInt(process.env.MAX_OUTBOX || '20000', 10);
  const POLL_MS = parseInt(process.env.POLL_MS || '20000', 10);
  const CKPT = process.env.CKPT || '/tmp/taleo-sf-fields-backfill';
  const PLATFORMS = (process.env.ATS || 'taleo,successfactors').split(',').map((s) => s.trim()).filter(Boolean);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitForOutbox() {
    for (;;) {
      const { rows: [o] } = await q('SELECT COUNT(*)::int n FROM jobs WHERE index_dirty_at IS NOT NULL');
      if (o.n < MAX_OUTBOX) return;
      await sleep(POLL_MS);
    }
  }

  async function write(updates) {
    if (!updates.length) return 0;
    await waitForOutbox();
    const col = (k) => updates.map((u) => (k in u.set ? u.set[k] : null));
    const has = (k) => updates.map((u) => k in u.set);
    const r = await q(
      `UPDATE jobs j SET
         title = CASE WHEN v.has_title THEN v.title ELSE j.title END,
         location = CASE WHEN v.has_location THEN v.location ELSE j.location END,
         department = CASE WHEN v.has_department THEN v.department ELSE j.department END,
         posted_at = COALESCE(j.posted_at, v.posted_at::timestamp),
         remote_worldwide = COALESCE(v.ww, j.remote_worldwide)
        FROM unnest($1::bigint[], $2::bool[], $3::text[], $4::bool[], $5::text[], $6::bool[], $7::text[],
                    $8::timestamptz[], $9::bool[])
             AS v(id, has_title, title, has_location, location, has_department, department, posted_at, ww)
       WHERE j.id = v.id AND j.removed_at IS NULL`,
      [updates.map((u) => u.id), has('title'), col('title'), has('location'), col('location'),
        has('department'), col('department'), col('posted_at'), updates.map((u) => u.ww)]);
    return r.rowCount || 0;
  }

  console.log(`mode: ${APPLY ? 'APPLY' : 'SHADOW'} · network ${NETWORK ? 'on' : 'off'} · platforms ${PLATFORMS.join(',')}`);
  for (const ats of PLATFORMS) {
    const ckpt = `${CKPT}.${ats}`;
    let from = 0;
    if (APPLY && fs.existsSync(ckpt)) {
      const saved = parseInt(fs.readFileSync(ckpt, 'utf8').trim(), 10);
      if (Number.isFinite(saved)) { from = saved; console.log(`${ats}: resuming from ${from}`); }
    }
    const n = { scanned: 0, stored: 0, needPage: 0, fetched: 0, filled: 0, located: 0, dated: 0, titled: 0, written: 0, gone: 0 };
    const samples = [];
    let fetchBudget = LIMIT || Infinity;
    for (;;) {
      const { rows } = await q(
        `SELECT id, ats, url, title, location, department, posted_at, workplace_type, is_remote, remote_worldwide,
                raw_data->>'source' AS source,
                ($4::int = 0 OR COALESCE(posted_at, first_seen_at) >= now() - make_interval(days => $4::int)) AS recent
           FROM jobs WHERE ats = $1 AND removed_at IS NULL AND id > $2 ORDER BY id LIMIT $3`, [ats, from, BATCH, SINCE_DAYS]);
      if (!rows.length) break;
      from = Number(rows[rows.length - 1].id);
      n.scanned += rows.length;
      const pending = [];
      const updates = [];
      for (const row of rows) {
        const fixed = storedRepair(row);
        if (fixed) n.stored++;
        const wants = needsPage(row, fixed);
        if (wants) n.needPage++;
        if (NETWORK && wants && fetchBudget > 0) { pending.push({ row, fixed }); fetchBudget--; }
        else if (fixed) updates.push({ row, set: fixed });
      }
      // Pass 2, CONCURRENCY pages at a time. The Taleo adapter caps nothing here: keep it low.
      for (let i = 0; i < pending.length; i += CONCURRENCY) {
        const slice = pending.slice(i, i + CONCURRENCY);
        const details = await Promise.all(slice.map(({ row }) => readPage(row).catch(() => null)));
        slice.forEach(({ row, fixed }, k) => {
          n.fetched++;
          if (!details[k]) n.gone++;
          const more = pageRepair(row, fixed, details[k]);
          if (more) n.filled++;
          const set = { ...(fixed || {}), ...(more || {}) };
          if (Object.keys(set).length) updates.push({ row, set });
        });
      }
      const placed = updates.filter((u) => 'location' in u.set).map((u) => u.row.id);
      const texts = new Map();
      if (placed.length) {
        const { rows: d } = await q('SELECT id, left(description, 20000) AS description FROM jobs WHERE id = ANY($1::bigint[])', [placed]);
        for (const r of d) texts.set(String(r.id), r.description);
      }
      for (const u of updates) {
        if (u.set.location && !u.row.location) n.located++;
        if (u.set.posted_at) n.dated++;
        if (u.set.title) n.titled++;
        // An empty place read as open anywhere; a row that gains one is classified again.
        u.ww = null;
        if ('location' in u.set) {
          const tags = classifyJob({ title: u.set.title || u.row.title, location: u.set.location, workplace_type: u.row.workplace_type, description: texts.get(String(u.row.id)) || '' });
          u.ww = !!(u.row.is_remote && tags.remote_worldwide);
        }
        u.id = u.row.id;
        if (samples.length < 10) {
          samples.push(`${u.row.id} ${JSON.stringify(u.row.title).slice(0, 50)} | ${JSON.stringify(u.row.location)} -> ${JSON.stringify(u.set)}`.slice(0, 260));
        }
      }
      if (APPLY) {
        n.written += await write(updates);
        fs.writeFileSync(ckpt, String(from));
      }
      process.stdout.write(`\r  ${ats}: scanned ${n.scanned} | stored fixes ${n.stored} | need a page ${n.needPage} | pages read ${n.fetched} (no posting ${n.gone}) | located ${n.located} dated ${n.dated} titled ${n.titled}${APPLY ? ` | written ${n.written}` : ''}   `);
    }
    console.log(`\n${ats}: ${JSON.stringify(n)}`);
    console.log(samples.join('\n'));
  }
  if (db.closeDb) await db.closeDb();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { storedRepair, needsPage, pageRepair, taleoTarget, suspectTitle };
